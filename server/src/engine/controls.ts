import fs from 'node:fs';
import path from 'node:path';
import { FRAMEWORKS_DIR, REPO_ROOT } from '../paths.js';
import type { EvaluationRule } from '../types.js';
import { validateRule } from './ruleValidation.js';

/** 에이전트 수집기가 실제로 보고하는 팩트 키 (agents/src/collectors: AWS/Host/DB·IdP/DataHub/LogReceiver 포함) */
export const AUTO_COLLECTABLE_FACTS: ReadonlySet<string> = new Set([
  'dev.source_code_access_and_secrets_protected',
  'privacy.auto_destruction_enabled',
  'tech.access_log_monthly_audit_enabled',
  'tech.access_log_retention_days',
  'tech.access_rights_review_interval_days',
  'tech.admin_mfa_enabled',
  'tech.admin_ports_restricted',
  'tech.antimalware_auto_update',
  'tech.backup_recovery_tested_within_days',
  'tech.cloud_public_storage_blocked',
  'tech.cloud_volumes_encrypted',
  'tech.encrypted_fields',
  'tech.endpoint_encryption_and_mdm_enforced',
  'tech.host_firewall_enabled',
  'tech.iam_access_key_max_age_days',
  'tech.kms_key_rotation_enabled',
  'tech.password_complexity_types',
  'tech.password_min_length',
  'tech.remote_access_vpn_mfa_enforced',
  'tech.security_patch_management_enforced',
  'tech.ssh_root_login_disabled',
  'tech.terminated_account_revoked_within_hours',
  'tech.threat_detection_enabled',
  'tech.time_sync_enabled',
  'tech.tls_min_version',
  'tech.unused_credential_max_days',
  'tech.vulnerability_scan_interval_days',
]);

export interface ControlMaster {
  code: string;
  name: string;
  domain: string;
}

export const CONTROL_MASTER_PATH = path.join(FRAMEWORKS_DIR, 'isms-p', 'controls.csv');
const LEGACY_CONTROL_MASTER_PATH = path.join(REPO_ROOT, 'docs', 'ismsp-controls.csv');

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** 공식 통제항목 목록 CSV(code,name,domain)를 읽는다. 파일이 없으면 null (코드 검증 불가 상태). */
export function loadControlMaster(file?: string): ControlMaster[] | null {
  const target = file
    ? file
    : fs.existsSync(CONTROL_MASTER_PATH)
      ? CONTROL_MASTER_PATH
      : LEGACY_CONTROL_MASTER_PATH;
  if (!fs.existsSync(target)) return null;
  const lines = fs.readFileSync(target, 'utf-8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  const rows = lines.slice(1).map(splitCsvLine);
  return rows
    .filter((r) => /^[A-Za-z0-9]+([.\-][A-Za-z0-9]+)+$/.test(r[0] ?? '') && /\d/.test(r[0] ?? ''))
    .map((r) => ({ code: r[0], name: r[1] ?? '', domain: r[2] ?? '' }));
}

export interface ControlCoverageRow {
  code: string;
  name: string;
  domain: string;
  ruleIds: string[];
  /** 연결된 규칙이 쓰는 팩트 중 에이전트가 자동 수집하는 비율 구분 */
  automation: 'AUTO' | 'PARTIAL' | 'MANUAL' | 'NO_RULE';
}

export interface CoverageReport {
  masterLoaded: boolean;
  masterCount: number;
  totalRules: number;
  /** 'TBD' 등 마스터에 없는 코드를 가진 규칙: 공식 코드 검수가 필요 */
  unverifiedRules: Array<{ ruleId: string; code: string }>;
  covered: number;
  coveragePercent: number | null;
  controls: ControlCoverageRow[];
  ruleAutomation: { auto: number; partial: number; manual: number };
  invalidRules: Array<{ ruleId: string; errors: string[] }>;
}

function factsOf(rule: EvaluationRule): string[] {
  return [...(rule.evaluation.all ?? []), ...(rule.evaluation.any ?? [])].map((c) => c.fact);
}

export function ruleAutomationLevel(rule: EvaluationRule): 'AUTO' | 'PARTIAL' | 'MANUAL' {
  const facts = factsOf(rule);
  const auto = facts.filter((f) => AUTO_COLLECTABLE_FACTS.has(f)).length;
  if (facts.length > 0 && auto === facts.length) return 'AUTO';
  return auto > 0 ? 'PARTIAL' : 'MANUAL';
}

export function computeCoverage(rules: EvaluationRule[], master: ControlMaster[] | null): CoverageReport {
  const active = rules.filter((r) => r.status === 'ACTIVE');
  const codes = new Set((master ?? []).map((m) => m.code));
  const ruleAutomation = { auto: 0, partial: 0, manual: 0 };
  for (const r of active) {
    const lv = ruleAutomationLevel(r);
    if (lv === 'AUTO') ruleAutomation.auto += 1;
    else if (lv === 'PARTIAL') ruleAutomation.partial += 1;
    else ruleAutomation.manual += 1;
  }

  const controls: ControlCoverageRow[] = (master ?? []).map((m) => {
    const linked = active.filter((r) => r.ismspControlCode === m.code);
    let automation: ControlCoverageRow['automation'] = 'NO_RULE';
    if (linked.length > 0) {
      const levels = linked.map(ruleAutomationLevel);
      automation = levels.every((l) => l === 'AUTO') ? 'AUTO' : levels.some((l) => l !== 'MANUAL') ? 'PARTIAL' : 'MANUAL';
    }
    return { ...m, ruleIds: linked.map((r) => r.ruleId), automation };
  });
  const covered = controls.filter((c) => c.ruleIds.length > 0).length;

  return {
    masterLoaded: master !== null,
    masterCount: master?.length ?? 0,
    totalRules: active.length,
    unverifiedRules: active
      .filter((r) => master === null || !codes.has(r.ismspControlCode))
      .map((r) => ({ ruleId: r.ruleId, code: r.ismspControlCode })),
    covered,
    coveragePercent: master && master.length > 0 ? Math.round((covered / master.length) * 1000) / 10 : null,
    controls,
    ruleAutomation,
    invalidRules: active
      .map((r) => ({ ruleId: r.ruleId, errors: validateRule(r) }))
      .filter((x) => x.errors.length > 0),
  };
}
