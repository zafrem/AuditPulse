import { llmConfigured } from './engine/llm.js';
import { runDeterministicEvaluation } from './engine/evaluator.js';
import { syncActionItemsFromEvaluation } from './engine/actions.js';
import type { NotificationDispatcher } from './engine/notifications.js';
import { processDueDataRequestReminders } from './engine/reminders.js';
import type { AuditPulseStore } from './db.js';
import type { EvaluationRun, SchedulerStatus } from './types.js';

export class ContinuousMonitor {
  private timer: NodeJS.Timeout | null = null;
  private enabled = true;
  private intervalSeconds: number;
  private lastRunAt: string | null = null;
  private nextRunAt: string | null = null;
  private totalRuns = 0;

  constructor(
    private readonly store: AuditPulseStore,
    defaultIntervalSeconds = 300,
    private readonly notifier?: NotificationDispatcher,
  ) {
    this.intervalSeconds = Math.max(10, defaultIntervalSeconds);
  }

  public executeEvaluation(trigger: EvaluationRun['trigger'], actor = 'SYSTEM'): EvaluationRun {
    const posture = this.store.getCurrentPosture();
    const rules = this.store.getAllRules();
    const prev = this.store.getLatestEvaluationRun();

    const run = runDeterministicEvaluation({
      posture,
      rules,
      trigger,
      rulesetVersion: this.store.getMeta('ruleset_version', '2026.1.0'),
      lawBaselineVersion: this.store.getMeta('law_baseline_version', '2026-Q4-BASELINE'),
      previousComplianceRate: prev ? prev.summary.complianceRate : null,
    });

    this.store.saveEvaluationRun(run);
    syncActionItemsFromEvaluation(this.store, run);
    this.store.addAuditLog(
      actor,
      'EVALUATION_EXECUTED',
      run.id,
      `트리거=${trigger}, 준수율=${run.summary.complianceRate}%, 미충족=${run.summary.failCount + run.summary.partialCount}건, 만료임박=${run.summary.warnCount}건`,
    );

    if (this.notifier && trigger !== 'INITIAL') {
      void this.notifier.notifyFromEvaluation(run).catch(() => {});
    }

    if (trigger === 'SCHEDULED') {
      this.lastRunAt = run.executedAt;
      this.totalRuns += 1;
      void processDueDataRequestReminders(this.store, { notifier: this.notifier }).catch(() => {});
    }

    return run;
  }

  public start(): void {
    if (!this.store.getLatestEvaluationRun()) {
      this.executeEvaluation('INITIAL', 'SYSTEM');
    }
    this.scheduleNext();
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.enabled) {
      this.nextRunAt = null;
      return;
    }

    this.nextRunAt = new Date(Date.now() + this.intervalSeconds * 1000).toISOString();
    this.timer = setInterval(() => {
      try {
        this.executeEvaluation('SCHEDULED', 'SCHEDULER');
        this.nextRunAt = new Date(Date.now() + this.intervalSeconds * 1000).toISOString();
      } catch (err) {
        this.store.addAuditLog('SCHEDULER', 'SCHEDULED_RUN_ERROR', 'monitor', String(err));
      }
    }, this.intervalSeconds * 1000);
    this.timer.unref?.();
  }

  public configure(opts: { enabled?: boolean; intervalSeconds?: number }, actor = 'Compliance Admin'): SchedulerStatus {
    if (typeof opts.enabled === 'boolean') {
      this.enabled = opts.enabled;
    }
    if (typeof opts.intervalSeconds === 'number' && Number.isFinite(opts.intervalSeconds)) {
      this.intervalSeconds = Math.max(10, Math.min(86400, Math.floor(opts.intervalSeconds)));
    }
    this.scheduleNext();
    this.store.addAuditLog(
      actor,
      'SCHEDULER_CONFIGURED',
      'continuous-monitor',
      `enabled=${this.enabled}, intervalSeconds=${this.intervalSeconds}`,
    );
    return this.getStatus();
  }

  public resetAfterDataWipe(): void {
    this.enabled = false;
    this.lastRunAt = null;
    this.totalRuns = 0;
    this.scheduleNext();
  }

  public getStatus(): SchedulerStatus {
    return {
      enabled: this.enabled,
      intervalSeconds: this.intervalSeconds,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
      totalRuns: this.totalRuns,
      lawApiConfigured: Boolean(process.env.LAW_API_OC?.trim()),
      llmConfigured: llmConfigured(),
    };
  }
}
