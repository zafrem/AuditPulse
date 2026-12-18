import { generateGroupToken, hashToken, validateEnrollmentTokenInput } from './engine/enrollmentTokens.js';
import {
  DEFAULT_AGENT_LIMIT,
  MAX_AGENT_LIMIT,
  filterAgents,
  sortAgentsAbnormalFirst,
  summarizeAgentFleet,
  type HealthFilter,
} from './engine/agentFleet.js';
import {
  DEFAULT_GROUP_BY,
  DEFAULT_TOP_N,
  MAX_GROUP_BY_KEYS,
  MAX_TOP_N,
  validateGroupBy,
} from './engine/groupAggregation.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { SAMPLES_DIR } from './paths.js';
import { FACT_SCHEMA, FACT_SCHEMA_VERSION, getFactField, validatePosturePatch } from './engine/schema.js';
import { parseStructuredConfig, runCloudConnectorMock } from './engine/configParser.js';
import { runDeterministicEvaluation } from './engine/evaluator.js';
import { readLawMarkdownContent } from './engine/lawSync.js';
import { runLawSync } from './engine/lawPipeline.js';
import { validateRule } from './engine/ruleValidation.js';
import { apiKeyPresent, clearLlmApiKey, getLlmApiKeyStatus, getRuntimeLlmSettings, saveLlmApiKey, saveLlmSettings } from './engine/llm.js';
import { approveTemplate, checklistToMarkdown, fillTemplates, generateLawTemplate, listTemplates, readTemplate } from './engine/lawTemplate.js';
import { getLlmUsage } from './engine/llm.js';
import { verifyAuditExport } from './auditExport.js';
import {
  ENVIRONMENTS,
  MANAGEMENT_STATUSES,
  recommendInventory,
  SYSTEM_TYPES,
  validateInventoryInput,
} from './engine/inventory.js';
import {
  SCOPE_VALUES,
  TAG_AUTHORITIES,
  TAG_VALUE_TYPES,
  computeEffectiveAssetMetadata,
  detectParentCycle,
  matchesTagFilter,
  validateScopeDecisionInput,
  validateTagDefinitionInput,
  validateTagValue,
  type TagValue,
} from './engine/assetTags.js';
import {
  COLLECTOR_PROVIDER_SCHEMAS,
  prepareCollectorConfigSave,
  toPublicCollectorConfig,
} from './engine/collectorConfig.js';
import {
  DATA_REQUEST_CATEGORIES,
  DATA_REQUEST_CHANNELS,
  DATA_REQUEST_STATUSES,
  loadEmailSettings,
  processDueDataRequestReminders,
  saveEmailSettings,
  sendDataRequestReminder,
  sendEmailMessage,
  toPublicEmailSettings,
  validateDataRequestInput,
  type DataRequestStatus,
} from './engine/reminders.js';
import { buildProvenance } from './engine/provenance.js';
import { lawGapReportToMarkdown, runLawGapAnalysis } from './engine/lawGapAnalysis.js';
import { computeCoverage, loadControlMaster } from './engine/controls.js';
import {
  buildRuleFrameworkImpactMap,
  computeUnifiedStrictestBaseline,
  evaluateFrameworkFromRun,
  generateFrameworkMarkdownReport,
  getFrameworkPack,
  listFrameworkPacks,
  projectFrameworkViewToEvaluationRun,
} from './engine/frameworks.js';
import {
  buildArchitectureAggregation,
  createArchitectureRequestRecord,
  generateArchitectureMarkdownReport,
  validateArchitectureRequestInput,
  validateArchitectureSubmission,
} from './engine/architecture.js';
import {
  evaluateMappedPolicy,
  mapInternalPolicyClauses,
  publishInternalPolicyFrameworkPack,
  SAMPLE_INTERNAL_POLICY_NAME,
  SAMPLE_INTERNAL_POLICY_TEXT,
  sanitizePolicyClauses,
  type MappedPolicyClause,
} from './engine/policyMapper.js';
import {
  analyzePolicyPortfolio,
  buildPolicyDocumentFromInput,
  extractTextFromUploadedPolicy,
  generatePolicyPortfolioMarkdownReport,
  publishPortfolioFrameworkPack,
  runLlmPolicyPortfolioReview,
  SAMPLE_POLICY_SUITE,
  type PolicyPortfolioLlmReview,
} from './engine/policyPortfolio.js';
import { buildCertificationPackage, generateCertificationExcel, generateCertificationMarkdown } from './reports/certification.js';
import { OVERRIDE_REASON_CODES, mergeFacts } from './engine/merge.js';
import type { EvaluationRule, OverrideReasonCode, PolicyDocumentRecord } from './types.js';
import { generatePdfReport, type PdfFrameworkRow } from './reports/pdf.js';
import {
  generateClaudeReportAnalysis,
  loadReportAnalysis,
  saveReportAnalysis,
  validateReportAnalysisInput,
} from './engine/reportAnalysis.js';
import { generateCsvReport, generateExcelReport } from './reports/excel.js';
import { generateJsonReport, generateMarkdownReport } from './reports/text.js';
import {
  buildContinuousOpsReport,
  generateContinuousOpsExcel,
  generateContinuousOpsMarkdown,
} from './reports/continuous.js';
import { ALL_ROLES, AUDIT_READ_ROLES, COMPLIANCE_ROLES, WRITE_POSTURE_ROLES, actorName, authorize, isProduction } from './auth.js';
import type { AuditPulseStore } from './db.js';
import type { ContinuousMonitor } from './scheduler.js';
import type { AgentManagerCore } from './agentManager.js';
import { sortAndSummarizeActionItems, syncActionItemsFromEvaluation } from './engine/actions.js';
import { decryptBuffer, encryptBuffer, isEncryptedPayload, resolveEvidenceKey } from './engine/crypto.js';
import { buildFrameworkEvidenceBinderZip } from './engine/evidenceBinder.js';
import { resetSystemData, seedDemoData } from './engine/demoData.js';
import {
  NotificationDispatcher,
  loadNotificationSettings,
  maskWebhookUrl,
  saveNotificationSettings,
} from './engine/notifications.js';
import type { ActionItemStatus, NotificationSettings } from './types.js';

export function createApiRouter(
  store: AuditPulseStore,
  monitor: ContinuousMonitor,
  agentManager?: AgentManagerCore,
  notifier: NotificationDispatcher = new NotificationDispatcher(store),
): express.Router {
  const router = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
  });

  // 0. 현재 인증 사용자/역할 조회 (운영 모드 토큰 로그인 UI 연동)
  router.get('/auth/me', authorize(...ALL_ROLES), (req, res) => {
    const prod = isProduction();
    res.json({
      authEnabled: Boolean(process.env.AUDITPULSE_API_TOKENS?.trim()),
      isProduction: prod,
      mockConnectorEnabled: !prod,
      dataResetEnabled: !prod || process.env.ALLOW_DATA_RESET === 'true',
      demoSeedEnabled: !prod,
      actor: req.actor ?? { name: 'dev-local', role: 'SYSTEM_ADMIN' },
    });
  });

  // 0-1. 전체 운영 데이터 초기화 (SYSTEM_ADMIN 전용, 명시적 확인 토큰 필수)
  router.post('/system/reset', authorize('SYSTEM_ADMIN'), (req, res) => {
    if (isProduction() && process.env.ALLOW_DATA_RESET !== 'true') {
      res.status(403).json({
        message: '운영 환경(NODE_ENV=production)에서는 전체 데이터 초기화가 차단되어 있습니다. (ALLOW_DATA_RESET=true 필요)',
      });
      return;
    }
    const confirm = (req.body as { confirm?: string } | undefined)?.confirm;
    if (confirm !== 'RESET_ALL_DATA') {
      res.status(400).json({
        message: '초기화를 진행하려면 요청 본문에 { "confirm": "RESET_ALL_DATA" }를 포함해야 합니다.',
      });
      return;
    }
    const result = resetSystemData(store, monitor, actorName(req));
    res.json(result);
  });

  // 0-2. GitHub 버전 관리 데모 데이터셋 적재 (SYSTEM_ADMIN 전용, 운영 환경 차단)
  router.post('/system/load-demo', authorize('SYSTEM_ADMIN'), async (req, res) => {
    if (isProduction()) {
      res.status(403).json({
        message: '운영 환경(NODE_ENV=production)에서는 데모 데이터 적재가 비활성화되어 있습니다.',
      });
      return;
    }
    try {
      const result = await seedDemoData(store, monitor, actorName(req));
      res.json(result);
    } catch (err) {
      res.status(500).json({ message: `데모 데이터 적재 실패: ${(err as Error).message}` });
    }
  });

  // 1. 정형 스키마 정의 조회 (UI 동적 렌더링용)
  router.get('/schema', authorize(...ALL_ROLES), (req, res) => {
    res.json({
      schemaVersion: FACT_SCHEMA_VERSION,
      fields: FACT_SCHEMA,
    });
  });

  // 2. 현재 회사 현황 스냅샷 조회
  router.get('/posture', authorize(...ALL_ROLES), (req, res) => {
    res.json(store.getCurrentPosture());
  });

  // 3. 정형 웹 폼 현황 업데이트 + 즉시 자동 재평가
  router.put('/posture', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const body = req.body as {
      companyName?: string;
      facts?: Record<string, unknown>;
      overrides?: Record<string, string>;
    };
    const current = store.getCurrentPosture();
    const now = new Date().toISOString();

    const { updates, errors } = validatePosturePatch(body.facts ?? {}, 'WEB_FORM');
    if (errors.length > 0) {
      res.status(400).json({ message: '정형 스키마 검증 실패', errors });
      return;
    }

    // 자동 수집값을 수동으로 덮어쓰려면 사유 코드(Enum)가 필요하다. (FR-INP-005)
    const overrides: Record<string, OverrideReasonCode> = {};
    for (const [key, code] of Object.entries(body.overrides ?? {})) {
      if (!OVERRIDE_REASON_CODES.includes(code as OverrideReasonCode)) {
        res.status(400).json({
          message: `허용되지 않은 오버라이드 사유 코드입니다: ${code}`,
          allowedReasonCodes: OVERRIDE_REASON_CODES,
        });
        return;
      }
      overrides[key] = code as OverrideReasonCode;
    }

    const merged = mergeFacts(current.facts, updates, { actor: actorName(req), overrides });
    if (merged.conflicts.length > 0) {
      res.status(409).json({
        message: '자동 수집값과 다른 수동 입력입니다. 덮어쓰려면 필드별 사유 코드를 선택하세요.',
        conflicts: merged.conflicts,
        allowedReasonCodes: OVERRIDE_REASON_CODES,
      });
      return;
    }

    const updatedSnapshot = {
      ...current,
      id: `posture-${Date.now()}`,
      companyName:
        typeof body.companyName === 'string' && body.companyName.trim().length > 0
          ? body.companyName.trim()
          : current.companyName,
      updatedAt: now,
      facts: merged.facts,
    };

    store.savePostureSnapshot(updatedSnapshot);
    store.addAuditLog(
      actorName(req),
      'POSTURE_UPDATED',
      updatedSnapshot.id,
      `웹 폼 정형 입력 ${merged.applied.length + merged.overridden.length}개 필드 갱신`,
    );
    for (const key of merged.overridden) {
      const ov = merged.facts[key].override;
      store.addAuditLog(
        actorName(req),
        'FACT_OVERRIDDEN',
        key,
        `자동 수집값(${JSON.stringify(ov?.previous.value)}, ${ov?.previous.source}) → 수동값(${JSON.stringify(merged.facts[key].value)}), 사유=${ov?.reasonCode}, 만료=${ov?.expiresAt.slice(0, 10)}`,
      );
    }

    const evaluation = monitor.executeEvaluation('POSTURE_UPDATE', actorName(req));
    res.json({ posture: updatedSnapshot, evaluation });
  });

  // 4. 인프라/보안 설정 파일(JSON/YAML) 업로드 임포트 + 즉시 자동 재평가
  router.post('/posture/import', authorize(...WRITE_POSTURE_ROLES), upload.single('file'), (req, res) => {
    let rawText = '';
    let format: 'json' | 'yaml' = 'json';

    if (req.file) {
      rawText = req.file.buffer.toString('utf-8');
      format = /\.ya?ml$/i.test(req.file.originalname) ? 'yaml' : 'json';
    } else if (typeof req.body?.content === 'string') {
      rawText = req.body.content;
      format = req.body.format === 'yaml' ? 'yaml' : 'json';
    } else {
      res.status(400).json({ message: 'JSON 또는 YAML 설정 파일(또는 content)을 제공해야 합니다.' });
      return;
    }

    const parsed = parseStructuredConfig(rawText, format, 'CONFIG_FILE_UPLOAD');
    if (parsed.errors.length > 0) {
      res.status(400).json({ message: '설정 파일 스키마 검증 실패', errors: parsed.errors, warnings: parsed.warnings });
      return;
    }

    const current = store.getCurrentPosture();
    // 파일 임포트는 필드별 사유를 받을 수 없으므로, 신선한 자동 수집값과 충돌하는 항목은 건너뛰고 보고한다.
    const merged = mergeFacts(current.facts, parsed.updates, { actor: actorName(req) });
    const updatedSnapshot = {
      ...current,
      id: `posture-${Date.now()}`,
      companyName: parsed.companyName ?? current.companyName,
      updatedAt: new Date().toISOString(),
      facts: merged.facts,
    };

    store.savePostureSnapshot(updatedSnapshot);
    store.addAuditLog(
      actorName(req),
      'CONFIG_IMPORTED',
      updatedSnapshot.id,
      `${format.toUpperCase()} 설정 파일 자동 매핑 ${merged.applied.length}/${parsed.mappedCount}개 필드 적용, 자동수집값과 충돌로 제외 ${merged.conflicts.length}개`,
    );

    const evaluation = monitor.executeEvaluation('POSTURE_UPDATE', actorName(req));
    res.json({
      mappedCount: parsed.mappedCount,
      appliedCount: merged.applied.length,
      conflicts: merged.conflicts,
      warnings: [
        ...parsed.warnings,
        ...merged.conflicts.map(
          (c) => `${c.factKey}: 신선한 자동 수집값(${c.autoSource})과 달라 반영하지 않았습니다. 웹 폼에서 사유 코드와 함께 덮어쓰세요.`,
        ),
      ],
      posture: updatedSnapshot,
      evaluation,
    });
  });

  // 5. 읽기 전용 클라우드 커넥터 자동 수집 실행 (개발/시연 전용 Mock; 운영 환경에서는 차단)
  router.post('/posture/connector/cloud', authorize(...COMPLIANCE_ROLES), (req, res) => {
    if (isProduction()) {
      res.status(403).json({
        message: '운영 환경에서는 시뮬레이션(Mock) 클라우드 커넥터를 사용할 수 없습니다. 실수집 에이전트를 연동하세요.',
      });
      return;
    }
    const parsed = runCloudConnectorMock();
    const current = store.getCurrentPosture();
    const merged = mergeFacts(current.facts, parsed.updates, { actor: actorName(req) });
    const updatedSnapshot = {
      ...current,
      id: `posture-${Date.now()}`,
      updatedAt: new Date().toISOString(),
      facts: merged.facts,
    };

    store.savePostureSnapshot(updatedSnapshot);
    store.addAuditLog(
      actorName(req),
      'CONNECTOR_SYNC',
      updatedSnapshot.id,
      `클라우드(AWS Read-Only Mock) 설정 ${parsed.mappedCount}개 항목 자동 수집`,
    );

    const evaluation = monitor.executeEvaluation('POSTURE_UPDATE', actorName(req));
    res.json({
      mappedCount: parsed.mappedCount,
      posture: updatedSnapshot,
      evaluation,
    });
  });

  // 6. 증적 파일 및 유효기간 메타데이터 등록 + AES-256-GCM 암호화 저장 + SHA-256 해시 기록 + 즉시 자동 재평가
  const ALLOWED_EVIDENCE_EXTS = new Set([
    '.pdf', '.png', '.jpg', '.jpeg', '.xlsx', '.xls', '.csv', '.txt', '.md', '.json', '.yaml', '.yml', '.docx', '.pptx',
  ]);

  router.post('/posture/evidence', authorize(...WRITE_POSTURE_ROLES), upload.single('file'), (req, res) => {
    const {
      factKey,
      documentType,
      approvedDate,
      renewalCycleDays,
      owner,
      fileName: fallbackFileName,
      periodLabel,
    } = req.body as Record<string, string | undefined>;

    if (!factKey || !approvedDate || !/^\d{4}-\d{2}-\d{2}$/.test(approvedDate)) {
      res.status(400).json({ message: 'factKey 및 승인일(YYYY-MM-DD)은 필수 항목입니다.' });
      return;
    }
    if (!getFactField(factKey)) {
      res.status(400).json({ message: `정의되지 않은 정형 팩트 키입니다: ${factKey}` });
      return;
    }

    const cycleDays = Number(renewalCycleDays ?? 365);
    if (!Number.isInteger(cycleDays) || cycleDays < 1 || cycleDays > 1825) {
      res.status(400).json({ message: '유효기간(renewalCycleDays)은 1~1825 사이의 정수여야 합니다.' });
      return;
    }

    const fileName = req.file?.originalname ?? fallbackFileName ?? `${factKey}_증적_${approvedDate}.pdf`;
    const ext = path.extname(fileName).toLowerCase();
    if (req.file && (!ext || !ALLOWED_EVIDENCE_EXTS.has(ext))) {
      res.status(400).json({ message: `허용되지 않는 증적 파일 확장자입니다: ${ext || '(확장자 없음)'}` });
      return;
    }

    const fileBuffer = req.file?.buffer ?? Buffer.from(`${factKey}:${approvedDate}:${fileName}`, 'utf-8');
    const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');

    const storedName = `${Date.now()}-${sha256.slice(0, 12)}-${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}.enc`;
    const storedPath = path.join(store.evidenceDir, storedName);
    let encrypted = false;
    if (req.file) {
      const encKey = resolveEvidenceKey(store.dataDir);
      const cipherBuf = encryptBuffer(fileBuffer, encKey);
      fs.writeFileSync(storedPath, cipherBuf, { mode: 0o600 });
      encrypted = true;
    }

    const current = store.getCurrentPosture();
    const now = new Date().toISOString();
    const isAdminActor = req.actor?.role === 'SYSTEM_ADMIN' || req.actor?.role === 'COMPLIANCE_ADMIN';
    const evidenceRecord = {
      id: `ev-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      factKey,
      fileName,
      documentType: documentType || 'GENERAL_EVIDENCE',
      approvedDate,
      renewalCycleDays: cycleDays,
      owner: owner || actorName(req) || '보안담당자',
      sha256,
      uploadedAt: now,
      storedPath: req.file ? storedPath : undefined,
      encrypted,
      mimeType: req.file?.mimetype || 'application/octet-stream',
      fileSize: req.file?.size ?? fileBuffer.length,
      periodLabel: periodLabel?.trim() || approvedDate.slice(0, 7),
      reviewStatus: isAdminActor ? ('APPROVED' as const) : ('PENDING' as const),
      reviewedBy: isAdminActor ? actorName(req) : null,
      reviewedAt: isAdminActor ? now : null,
      reviewNote: null,
    };

    // 시계열 다중 증적 저장소에 이력 보존 (기존 posture.evidences에도 최신 유효 증적 유지)
    store.upsertEvidenceItem(evidenceRecord);
    const activeList = store
      .listEvidenceItems(factKey)
      .filter((e) => e.reviewStatus !== 'REJECTED');
    const latestActive = activeList[0] ?? evidenceRecord;

    const updatedSnapshot = {
      ...current,
      id: `posture-${Date.now()}`,
      updatedAt: now,
      evidences: {
        ...current.evidences,
        [factKey]: latestActive,
      },
    };

    store.savePostureSnapshot(updatedSnapshot);
    store.addAuditLog(
      actorName(req),
      'EVIDENCE_UPLOADED',
      factKey,
      `id=${evidenceRecord.id}, 파일=${fileName}, 기간=${evidenceRecord.periodLabel}, 검토=${evidenceRecord.reviewStatus}, 암호화=${encrypted ? 'AES-256-GCM' : 'METADATA_ONLY'}, 승인일=${approvedDate}, 주기=${cycleDays}일, SHA256=${sha256.slice(0, 12)}`,
    );

    const evaluation = monitor.executeEvaluation('POSTURE_UPDATE', actorName(req));
    res.json({ evidence: evidenceRecord, historyCount: activeList.length, posture: updatedSnapshot, evaluation });
  });

  // 6-2. 시계열 다중 증적 목록 조회 · 개별 다운로드 · 2단계 검토 승인/반려
  router.get('/evidences', authorize(...ALL_ROLES), (req, res) => {
    const factKey = typeof req.query.factKey === 'string' && req.query.factKey.trim() ? req.query.factKey.trim() : undefined;
    const fromVault = store.listEvidenceItems(factKey);
    const seen = new Set(fromVault.map((e) => e.id));
    const current = store.getCurrentPosture();
    const legacy = Object.values(current.evidences ?? {}).filter(
      (e) => (!factKey || e.factKey === factKey) && !seen.has(e.id),
    );
    const items = [...fromVault, ...legacy].sort(
      (a, b) => b.approvedDate.localeCompare(a.approvedDate) || b.uploadedAt.localeCompare(a.uploadedAt),
    );
    const countsByFact: Record<string, number> = {};
    for (const item of items) {
      if (item.reviewStatus !== 'REJECTED') {
        countsByFact[item.factKey] = (countsByFact[item.factKey] ?? 0) + 1;
      }
    }
    res.json({
      summary: {
        total: items.length,
        approved: items.filter((i) => (i.reviewStatus ?? 'APPROVED') === 'APPROVED').length,
        pending: items.filter((i) => i.reviewStatus === 'PENDING').length,
        rejected: items.filter((i) => i.reviewStatus === 'REJECTED').length,
        encryptedFiles: items.filter((i) => Boolean(i.storedPath)).length,
      },
      countsByFact,
      items: items.map(({ storedPath: _hidden, ...safe }) => ({ ...safe, hasFile: Boolean(_hidden) })),
    });
  });

  router.get('/evidences/:id/download', authorize(...AUDIT_READ_ROLES), (req, res) => {
    const id = String(req.params.id);
    const ev =
      store.getEvidenceItemById(id) ??
      Object.values(store.getCurrentPosture().evidences ?? {}).find((e) => e.id === id) ??
      null;
    if (!ev || !ev.storedPath || !fs.existsSync(ev.storedPath)) {
      res.status(404).json({ message: '저장된 증적 파일을 찾을 수 없습니다.' });
      return;
    }
    try {
      const rawOnDisk = fs.readFileSync(ev.storedPath);
      const plaintext =
        ev.encrypted || isEncryptedPayload(rawOnDisk)
          ? decryptBuffer(rawOnDisk, resolveEvidenceKey(store.dataDir))
          : rawOnDisk;
      const actualHash = crypto.createHash('sha256').update(plaintext).digest('hex');
      if (actualHash !== ev.sha256) {
        store.addAuditLog(actorName(req), 'EVIDENCE_TAMPER_DETECTED', ev.factKey, `id=${ev.id}`);
        res.status(500).json({ message: '증적 파일 무결성(SHA-256) 검증에 실패했습니다.' });
        return;
      }
      store.addAuditLog(actorName(req), 'EVIDENCE_DOWNLOADED', ev.factKey, `id=${ev.id}, 파일=${ev.fileName}`);
      const safeName = ev.fileName.replace(/["\r\n]/g, '_');
      res.setHeader('Content-Type', ev.mimeType || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
      res.send(plaintext);
    } catch (err) {
      res.status(500).json({ message: `증적 복호화 실패: ${(err as Error).message}` });
    }
  });

  router.patch('/evidences/:id/review', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const ev = store.getEvidenceItemById(id);
    if (!ev) {
      res.status(404).json({ message: '증적 이력을 찾을 수 없습니다.' });
      return;
    }
    const body = (req.body ?? {}) as { reviewStatus?: string; reviewNote?: string };
    const nextStatus = String(body.reviewStatus ?? '').toUpperCase();
    if (nextStatus !== 'APPROVED' && nextStatus !== 'REJECTED') {
      res.status(400).json({ message: 'reviewStatus는 APPROVED 또는 REJECTED 여야 합니다.' });
      return;
    }
    const now = new Date().toISOString();
    const updated = {
      ...ev,
      reviewStatus: nextStatus as 'APPROVED' | 'REJECTED',
      reviewedBy: actorName(req),
      reviewedAt: now,
      reviewNote: typeof body.reviewNote === 'string' ? body.reviewNote.trim().slice(0, 300) : null,
    };
    store.upsertEvidenceItem(updated);

    // 최신 유효 증적으로 posture.evidences 동기화
    const current = store.getCurrentPosture();
    const activeList = store.listEvidenceItems(ev.factKey).filter((e) => e.reviewStatus !== 'REJECTED');
    const nextEvidences = { ...current.evidences };
    if (activeList.length > 0) {
      nextEvidences[ev.factKey] = activeList[0];
    } else {
      delete nextEvidences[ev.factKey];
    }
    const updatedSnapshot = {
      ...current,
      id: `posture-${Date.now()}`,
      updatedAt: now,
      evidences: nextEvidences,
    };
    store.savePostureSnapshot(updatedSnapshot);
    store.addAuditLog(
      actorName(req),
      nextStatus === 'APPROVED' ? 'EVIDENCE_APPROVED' : 'EVIDENCE_REJECTED',
      ev.factKey,
      `id=${ev.id}, note=${updated.reviewNote ?? '-'}`,
    );
    const evaluation = monitor.executeEvaluation('POSTURE_UPDATE', actorName(req));
    res.json({ evidence: updated, evaluation });
  });

  // 6-1. 암호화 저장된 증적 파일 복호화·무결성 검증 후 다운로드 (NFR-SEC-001)
  router.get('/posture/evidence/:factKey/download', authorize(...AUDIT_READ_ROLES), (req, res) => {
    const factKey = String(req.params.factKey);
    const current = store.getCurrentPosture();
    const ev = current.evidences[factKey];
    if (!ev || !ev.storedPath || !fs.existsSync(ev.storedPath)) {
      res.status(404).json({ message: '저장된 증적 파일을 찾을 수 없습니다(메타데이터 전용 항목이거나 파일 없음).' });
      return;
    }
    try {
      const rawOnDisk = fs.readFileSync(ev.storedPath);
      const plaintext =
        ev.encrypted || isEncryptedPayload(rawOnDisk)
          ? decryptBuffer(rawOnDisk, resolveEvidenceKey(store.dataDir))
          : rawOnDisk;
      const actualHash = crypto.createHash('sha256').update(plaintext).digest('hex');
      if (actualHash !== ev.sha256) {
        store.addAuditLog(actorName(req), 'EVIDENCE_TAMPER_DETECTED', factKey, `expected=${ev.sha256.slice(0, 12)}, actual=${actualHash.slice(0, 12)}`);
        res.status(500).json({ message: '증적 파일 무결성(SHA-256) 검증에 실패했습니다.' });
        return;
      }
      store.addAuditLog(actorName(req), 'EVIDENCE_DOWNLOADED', factKey, `파일=${ev.fileName}`);
      const safeName = ev.fileName.replace(/["\r\n]/g, '_');
      res.setHeader('Content-Type', ev.mimeType || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
      res.send(plaintext);
    } catch (err) {
      res.status(500).json({ message: `증적 복호화 실패: ${(err as Error).message}` });
    }
  });

  // 7. 평가 실행 이력 및 최신 결과 조회
  router.get('/evaluations', authorize(...ALL_ROLES), (_req, res) => {
    const latest = store.getLatestEvaluationRun();
    const history = store.listEvaluationRuns(25);
    const weeklyDelta = store.getPeriodDelta(7);
    const dailyHistory = store.listDailyMetricSnapshots(14);
    res.json({ latest, history, weeklyDelta, dailyHistory });
  });

  router.get('/metrics/history', authorize(...ALL_ROLES), (req, res) => {
    const rawDays = Number(req.query.days ?? 7);
    const days = Number.isFinite(rawDays) ? Math.min(Math.max(Math.round(rawDays), 1), 365) : 7;
    const rawLimit = Number(req.query.limit ?? Math.max(days + 1, 14));
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.round(rawLimit), 1), 365) : 30;
    res.json({
      delta: store.getPeriodDelta(days),
      snapshots: store.listDailyMetricSnapshots(limit),
    });
  });

  router.get('/evaluations/:id', authorize(...ALL_ROLES), (req, res) => {
    const run =
      req.params.id === 'latest' ? store.getLatestEvaluationRun() : store.getEvaluationRunById(String(req.params.id));
    if (!run) {
      res.status(404).json({ message: '평가 스냅샷을 찾을 수 없습니다.' });
      return;
    }
    res.json(run);
  });

  // 8. 즉시 평가 실행
  router.post('/evaluations/run', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const run = monitor.executeEvaluation('MANUAL', actorName(req));
    res.json(run);
  });

  // 8-1. ISMS-P 심사 제출 자료: 운영현황 + 관리체계 명세서 + 기준별 이행 증적 (xlsx | md | json)
  router.get('/certification/package', authorize(...AUDIT_READ_ROLES), async (req, res) => {
    const run = store.getLatestEvaluationRun();
    if (!run) {
      res.status(404).json({ message: '생성할 평가 결과가 없습니다. 먼저 평가를 실행하세요.' });
      return;
    }
    const pkg = buildCertificationPackage({
      run,
      rules: store.getAllRules(),
      master: loadControlMaster(),
      agents: store.listAgents().map(({ sessionToken: _hidden, ...safe }) => safe),
      observations: store.listAllAgentFactObservations(),
      baselines: store.getLawBaselines(),
      provenance: buildProvenance(store, run),
    });
    const format = String(req.query.format ?? 'xlsx').toLowerCase();
    const baseName = `AuditPulse-certification-${run.id}`;
    store.addAuditLog(actorName(req), 'CERTIFICATION_PACKAGE_EXPORTED', run.id, `format=${format}`);
    if (format === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.xlsx"`);
      res.send(await generateCertificationExcel(pkg));
    } else if (format === 'md') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.md"`);
      res.send(generateCertificationMarkdown(pkg));
    } else if (format === 'json') {
      res.json(pkg);
    } else {
      res.status(400).json({ message: '지원 포맷: xlsx, md, json' });
    }
  });

  // 8-2. 멀티 프레임워크 팩 목록 · 실시간 Crosswalk 평가 · 프레임워크별 리포트 (ISMS-P / ISO 27001 / SOC 2 등)
  router.get('/frameworks', authorize(...ALL_ROLES), (_req, res) => {
    const packs = listFrameworkPacks();
    const latest = store.getLatestEvaluationRun();
    const posture = latest ? store.getCurrentPosture() : undefined;
    const periodDelta = store.getPeriodDelta(7);
    const frameworks = packs.map((pack) => {
      const projection = latest ? evaluateFrameworkFromRun(pack, latest, posture) : null;
      const fwDelta = periodDelta.hasBaseline ? periodDelta.frameworkDeltas[pack.manifest.id] : undefined;
      return {
        id: pack.manifest.id,
        name: pack.manifest.name,
        shortName: pack.manifest.shortName,
        version: pack.manifest.version,
        weeklyDelta: fwDelta
          ? {
              delta: fwDelta.delta,
              baseline: fwDelta.baseline,
              baselineDate: periodDelta.baselineDate,
              actualDaysDiff: periodDelta.actualDaysDiff,
              isFullWindow: periodDelta.isFullWindow,
            }
          : null,
        jurisdiction: pack.manifest.jurisdiction,
        category: pack.manifest.category,
        isDefault: Boolean(pack.manifest.isDefault),
        description: pack.manifest.description,
        totalControls: pack.controls.length,
        domains: pack.manifest.domains,
        summary: projection?.summary ?? null,
      };
    });
    res.json({ frameworks });
  });

  // 8-2a. 통합 최강 기준선(Unified Strictest Baseline): 선택한 여러 인증을 한 번에 통과하기 위한 팩트별 최강 목표 임계치 합성
  router.get('/frameworks/baseline', authorize(...ALL_ROLES), (req, res) => {
    const allPacks = listFrameworkPacks();
    const rawIds = typeof req.query.ids === 'string' ? req.query.ids.trim() : '';
    const requestedIds = rawIds
      ? rawIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const selectedPacks =
      requestedIds.length > 0
        ? allPacks.filter((p) => requestedIds.includes(p.manifest.id))
        : allPacks;
    if (selectedPacks.length === 0) {
      res.status(404).json({ message: '선택한 프레임워크 팩을 찾을 수 없습니다.' });
      return;
    }
    const baseline = computeUnifiedStrictestBaseline(
      selectedPacks,
      store.getAllRules(),
      store.getCurrentPosture(),
    );
    res.json(baseline);
  });

  router.get('/frameworks/:id/evaluate', authorize(...ALL_ROLES), (req, res) => {
    const pack = getFrameworkPack(String(req.params.id));
    if (!pack) {
      res.status(404).json({ message: `프레임워크 팩을 찾을 수 없습니다: ${req.params.id}` });
      return;
    }
    const latest = store.getLatestEvaluationRun();
    if (!latest) {
      res.status(404).json({ message: '평가 결과가 없습니다.' });
      return;
    }
    res.json(evaluateFrameworkFromRun(pack, latest, store.getCurrentPosture()));
  });

  router.get('/frameworks/:id/report', authorize(...ALL_ROLES), (req, res) => {
    const pack = getFrameworkPack(String(req.params.id));
    if (!pack) {
      res.status(404).json({ message: `프레임워크 팩을 찾을 수 없습니다: ${req.params.id}` });
      return;
    }
    const latest = store.getLatestEvaluationRun();
    if (!latest) {
      res.status(404).json({ message: '리포트를 생성할 평가 결과가 없습니다.' });
      return;
    }
    const view = evaluateFrameworkFromRun(pack, latest, store.getCurrentPosture());
    const provenance = buildProvenance(store, latest);
    const format = String(req.query.format ?? 'md').toLowerCase();
    const baseName = `AuditPulse-${pack.manifest.id}-${latest.id}`;
    store.addAuditLog(actorName(req), 'FRAMEWORK_REPORT_EXPORTED', pack.manifest.id, `eval=${latest.id}, format=${format}`);

    if (format === 'md' || format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.md"`);
      res.send(generateFrameworkMarkdownReport(view, provenance));
      return;
    }
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.json"`);
      res.json({ provenance, ...view });
      return;
    }
    res.status(400).json({ message: '지원 포맷: md, json' });
  });

  // 8-2b-zip. 범용 멀티 프레임워크 증적 바인더 ZIP (통제별 폴더 + 복호화·무결성 검증 증적 + 색인 리포트 + SHA-256 매니페스트)
  router.get('/frameworks/:id/binder.zip', authorize(...AUDIT_READ_ROLES), (req, res) => {
    const pack = getFrameworkPack(String(req.params.id));
    if (!pack) {
      res.status(404).json({ message: `프레임워크 팩을 찾을 수 없습니다: ${req.params.id}` });
      return;
    }
    const latest = store.getLatestEvaluationRun();
    if (!latest) {
      res.status(404).json({ message: '바인더를 생성할 평가 결과가 없습니다.' });
      return;
    }
    const { zipBuffer, fileCount } = buildFrameworkEvidenceBinderZip({
      pack,
      run: latest,
      posture: store.getCurrentPosture(),
      rules: store.getAllRules(),
      evidenceHistory: store.listEvidenceItems(),
      dataDir: store.dataDir,
      provenance: buildProvenance(store, latest),
    });
    const baseName = `AuditPulse-${pack.manifest.id}-binder-${new Date().toISOString().slice(0, 10)}.zip`;
    store.addAuditLog(
      actorName(req),
      'FRAMEWORK_BINDER_EXPORTED',
      pack.manifest.id,
      `eval=${latest.id}, files=${fileCount}`,
    );
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}"`);
    res.send(zipBuffer);
  });

  // 8-2b. 사내 보안정책 매핑 · 비교분석 워크벤치 (Claude LLM 해석 + 휴리스틱 폴백 + 결정론적 대조)
  interface StoredPolicyMapping {
    policyName: string;
    policyText: string;
    interpreterMode: 'CLAUDE_LLM' | 'HEURISTIC' | 'HYBRID';
    clauses: MappedPolicyClause[];
  }

  const loadStoredPolicyMapping = (): StoredPolicyMapping | null => {
    const raw = store.getMeta('internal_policy_mapping', '');
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredPolicyMapping;
    } catch {
      return null;
    }
  };

  const isPolicyLlmReady = () => {
    const s = getRuntimeLlmSettings();
    return apiKeyPresent() && s.enabled && s.allowCompanyData;
  };

  router.get('/policy-mapper/sample', authorize(...ALL_ROLES), (_req, res) => {
    res.json({
      policyName: SAMPLE_INTERNAL_POLICY_NAME,
      policyText: SAMPLE_INTERNAL_POLICY_TEXT,
      llmReady: isPolicyLlmReady(),
    });
  });

  router.get('/policy-mapper/current', authorize(...ALL_ROLES), (_req, res) => {
    const saved = loadStoredPolicyMapping();
    const llmReady = isPolicyLlmReady();
    if (!saved) {
      res.json({ analysis: null, llmReady });
      return;
    }
    const latestRun = store.getLatestEvaluationRun();
    if (!latestRun) {
      res.json({ analysis: null, llmReady });
      return;
    }
    const analysis = evaluateMappedPolicy({
      ...saved,
      posture: store.getCurrentPosture(),
      latestRun,
      rules: store.getAllRules(),
      frameworkPacks: listFrameworkPacks(),
    });
    res.json({ analysis, llmReady });
  });

  router.post('/policy-mapper/analyze', authorize(...WRITE_POSTURE_ROLES), async (req, res) => {
    const body = (req.body ?? {}) as { policyName?: string; policyText?: string; useLlm?: boolean };
    const policyText = typeof body.policyText === 'string' ? body.policyText.trim() : '';
    if (policyText.length < 10) {
      res.status(400).json({ message: '분석할 사내 보안정책 내용을 10자 이상 입력해 주세요.' });
      return;
    }
    const policyName =
      typeof body.policyName === 'string' && body.policyName.trim()
        ? body.policyName.trim().slice(0, 120)
        : '사내 보안정책';
    const latestRun = store.getLatestEvaluationRun();
    if (!latestRun) {
      res.status(404).json({ message: '비교할 평가 결과가 아직 없습니다.' });
      return;
    }

    const rules = store.getAllRules();
    // 사내 보안정책 원문을 외부 Claude API로 보낼 때도 allowCompanyData 설정을 준수한다.
    const allowLlm = body.useLlm !== false && getRuntimeLlmSettings().allowCompanyData;
    const { clauses, interpreterMode } = await mapInternalPolicyClauses(policyText, rules, {
      useLlm: allowLlm,
    });

    const stored: StoredPolicyMapping = { policyName, policyText, interpreterMode, clauses };
    store.setMeta('internal_policy_mapping', JSON.stringify(stored));
    store.addAuditLog(
      actorName(req),
      'POLICY_MAPPED',
      policyName,
      `mode=${interpreterMode}, clauses=${clauses.length}`,
    );

    const analysis = evaluateMappedPolicy({
      ...stored,
      posture: store.getCurrentPosture(),
      latestRun,
      rules,
      frameworkPacks: listFrameworkPacks(),
    });
    res.json({ analysis, llmReady: isPolicyLlmReady() });
  });

  router.put('/policy-mapper/clauses', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const saved = loadStoredPolicyMapping();
    const latestRun = store.getLatestEvaluationRun();
    if (!saved || !latestRun) {
      res.status(404).json({ message: '먼저 사내 보안정책 분석을 실행해 주세요.' });
      return;
    }
    const body = (req.body ?? {}) as { clauses?: unknown[] };
    if (!Array.isArray(body.clauses)) {
      res.status(400).json({ message: 'clauses 배열이 필요합니다.' });
      return;
    }
    const allRules = store.getAllRules();
    const validRuleIds = new Set(allRules.filter((r) => r.status === 'ACTIVE').map((r) => r.ruleId));
    const { clauses: sanitizedClauses, errors } = sanitizePolicyClauses(body.clauses, validRuleIds);
    if (errors.length > 0) {
      res.status(400).json({ message: '사내 정책 조항 스키마 검증 실패', errors });
      return;
    }
    const updated: StoredPolicyMapping = {
      ...saved,
      clauses: sanitizedClauses,
    };
    store.setMeta('internal_policy_mapping', JSON.stringify(updated));
    store.addAuditLog(actorName(req), 'POLICY_MAPPING_UPDATED', saved.policyName, `clauses=${updated.clauses.length}`);

    const analysis = evaluateMappedPolicy({
      ...updated,
      posture: store.getCurrentPosture(),
      latestRun,
      rules: allRules,
      frameworkPacks: listFrameworkPacks(),
    });
    res.json({ analysis });
  });

  router.post('/policy-mapper/publish-pack', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const saved = loadStoredPolicyMapping();
    const latestRun = store.getLatestEvaluationRun();
    if (!saved || !latestRun) {
      res.status(404).json({ message: '등록할 사내 보안정책 매핑 결과가 없습니다.' });
      return;
    }
    const analysis = evaluateMappedPolicy({
      ...saved,
      posture: store.getCurrentPosture(),
      latestRun,
      rules: store.getAllRules(),
      frameworkPacks: listFrameworkPacks(),
    });
    const published = publishInternalPolicyFrameworkPack(analysis);
    store.addAuditLog(
      actorName(req),
      'INTERNAL_POLICY_PACK_PUBLISHED',
      'internal-policy',
      `controls=${published.controlCount}, mappedRules=${published.mappedRuleCount}`,
    );
    res.json({ published, frameworkId: 'internal-policy' });
  });

  // 8-2c. 다중 사규 임포트 · 자체 충돌/미달/누락 분석 · Claude LLM 심층 의미 분석
  const loadStoredPortfolioLlmReview = (): PolicyPortfolioLlmReview | null => {
    const raw = store.getMeta('policy_portfolio_llm_review', '');
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PolicyPortfolioLlmReview;
    } catch {
      return null;
    }
  };

  const buildCurrentPortfolio = () =>
    analyzePolicyPortfolio({
      documents: store.listPolicyDocuments(),
      posture: store.getCurrentPosture(),
      latestRun: store.getLatestEvaluationRun(),
      rules: store.getAllRules(),
      frameworkPacks: listFrameworkPacks(),
      llmReview: loadStoredPortfolioLlmReview(),
    });

  router.get('/policy-mapper/documents', authorize(...ALL_ROLES), (_req, res) => {
    const llmSettings = getRuntimeLlmSettings();
    res.json({
      portfolio: buildCurrentPortfolio(),
      llmReady: isPolicyLlmReady(),
      apiKeyConfigured: apiKeyPresent(),
      allowCompanyData: llmSettings.allowCompanyData,
    });
  });

  router.post(
    '/policy-mapper/documents/import',
    authorize(...WRITE_POSTURE_ROLES),
    upload.array('files', 20),
    async (req, res) => {
      const files = (req.files as Express.Multer.File[] | undefined) ?? [];
      const body = (req.body ?? {}) as {
        name?: string;
        category?: string;
        version?: string;
        fileName?: string;
        content?: string;
        useLlm?: string | boolean;
      };
      const wantLlm = body.useLlm !== false && body.useLlm !== 'false';
      const allowLlm = wantLlm && getRuntimeLlmSettings().allowCompanyData;
      const rules = store.getAllRules();
      const imported = [];

      try {
        if (files.length > 0) {
          for (const f of files) {
            const rawText = extractTextFromUploadedPolicy(f.originalname, f.buffer);
            if (rawText.trim().length < 10) {
              res.status(400).json({ message: `파일 본문이 너무 짧거나 비어 있습니다: ${f.originalname}` });
              return;
            }
            const baseName =
              files.length === 1 && typeof body.name === 'string' && body.name.trim()
                ? body.name.trim()
                : f.originalname.replace(/\.(md|txt|docx|html|htm)$/i, '');
            const doc = await buildPolicyDocumentFromInput({
              name: baseName,
              category: body.category as PolicyDocumentRecord['category'],
              version: body.version,
              fileName: f.originalname,
              rawText,
              actor: actorName(req),
              rules,
              useLlm: allowLlm,
            });
            store.upsertPolicyDocument(doc);
            imported.push(doc);
          }
        } else if (typeof body.content === 'string' && body.content.trim().length >= 10) {
          const doc = await buildPolicyDocumentFromInput({
            name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : '임포트 사내 사규',
            category: body.category as PolicyDocumentRecord['category'],
            version: body.version,
            fileName: body.fileName,
            rawText: body.content,
            actor: actorName(req),
            rules,
            useLlm: allowLlm,
          });
          store.upsertPolicyDocument(doc);
          imported.push(doc);
        } else {
          res.status(400).json({ message: '임포트할 사규 파일(.md/.txt/.docx/.html) 또는 10자 이상의 본문(content)이 필요합니다.' });
          return;
        }
      } catch (err) {
        res.status(400).json({ message: `사규 파일 파싱 실패: ${(err as Error).message}` });
        return;
      }

      store.addAuditLog(
        actorName(req),
        'POLICY_DOCUMENTS_IMPORTED',
        imported.map((d) => d.name).join(', ').slice(0, 120),
        `count=${imported.length}, clauses=${imported.reduce((n, d) => n + d.clauses.length, 0)}`,
      );
      res.status(201).json({
        importedCount: imported.length,
        imported: imported.map((d) => ({ id: d.id, name: d.name, clauseCount: d.clauses.length, interpreterMode: d.interpreterMode })),
        portfolio: buildCurrentPortfolio(),
        llmReady: isPolicyLlmReady(),
      });
    },
  );

  router.post('/policy-mapper/documents/import-samples', authorize(...WRITE_POSTURE_ROLES), async (req, res) => {
    const rules = store.getAllRules();
    const existingNames = new Set(store.listPolicyDocuments().map((d) => d.name));
    let importedCount = 0;
    for (const sample of SAMPLE_POLICY_SUITE) {
      if (existingNames.has(sample.name)) continue;
      const doc = await buildPolicyDocumentFromInput({
        ...sample,
        actor: actorName(req),
        rules,
        useLlm: false,
      });
      store.upsertPolicyDocument(doc);
      importedCount += 1;
    }
    store.addAuditLog(actorName(req), 'POLICY_SAMPLES_IMPORTED', 'sample-suite', `imported=${importedCount}`);
    res.status(201).json({ importedCount, portfolio: buildCurrentPortfolio(), llmReady: isPolicyLlmReady() });
  });

  router.delete('/policy-mapper/documents/:id', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const existing = store.getPolicyDocumentById(id);
    if (!existing || !store.deletePolicyDocument(id)) {
      res.status(404).json({ message: '사규 문서를 찾을 수 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'POLICY_DOCUMENT_DELETED', id, existing.name);
    res.json({ deleted: id, portfolio: buildCurrentPortfolio() });
  });

  router.post('/policy-mapper/portfolio/llm-review', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const settings = getRuntimeLlmSettings();
    if (!apiKeyPresent() || !settings.enabled) {
      res.status(409).json({
        message: 'Claude API 키(ANTHROPIC_API_KEY)가 설정되지 않았거나 LLM 기능이 꺼져 있습니다. [법령·규칙 > LLM 설정]을 확인하세요.',
      });
      return;
    }
    if (!settings.allowCompanyData) {
      res.status(409).json({
        message:
          '회사 데이터 외부 전송(allowCompanyData)이 비허용 상태입니다. 사규 심층 분석은 이메일·전화번호·내부 IP를 마스킹한 사규 조항을 Claude API로 전송합니다. [법령·규칙] 탭의 LLM 설정에서 allowCompanyData를 켠 뒤 실행하세요.',
      });
      return;
    }
    const docs = store.listPolicyDocuments();
    if (docs.length === 0) {
      res.status(400).json({ message: '먼저 분석할 사규 문서를 1권 이상 임포트하세요.' });
      return;
    }
    try {
      const llmReview = await runLlmPolicyPortfolioReview({
        documents: docs,
        rules: store.getAllRules(),
        frameworkPacks: listFrameworkPacks(),
      });
      store.setMeta('policy_portfolio_llm_review', JSON.stringify(llmReview));
      store.addAuditLog(
        actorName(req),
        'POLICY_PORTFOLIO_LLM_REVIEWED',
        llmReview.id,
        `docs=${llmReview.documentCount}, conflicts=${llmReview.semanticConflicts.length}, ambiguities=${llmReview.ambiguities.length}, gaps=${llmReview.semanticGaps.length}`,
      );
      res.json({ llmReview, portfolio: buildCurrentPortfolio() });
    } catch (err) {
      res.status(502).json({ message: `사규 LLM 심층 분석 실패: ${(err as Error).message}` });
    }
  });

  router.post('/policy-mapper/portfolio/publish-pack', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const docs = store.listPolicyDocuments();
    if (docs.length === 0) {
      res.status(404).json({ message: '등록할 임포트 사규 문서가 없습니다.' });
      return;
    }
    const published = publishPortfolioFrameworkPack(docs);
    store.addAuditLog(
      actorName(req),
      'INTERNAL_POLICY_PACK_PUBLISHED',
      'internal-policy',
      `docs=${docs.length}, controls=${published.controlCount}, mappedRules=${published.mappedRuleCount}`,
    );
    res.json({ published, frameworkId: 'internal-policy' });
  });

  router.get('/policy-mapper/portfolio/report', authorize(...ALL_ROLES), (req, res) => {
    const portfolio = buildCurrentPortfolio();
    const latestRun = store.getLatestEvaluationRun();
    const provenance = latestRun ? buildProvenance(store, latestRun) : undefined;
    const format = String(req.query.format ?? 'md').toLowerCase();
    const baseName = `AuditPulse-PolicyPortfolio-${new Date().toISOString().slice(0, 10)}`;
    store.addAuditLog(actorName(req), 'POLICY_PORTFOLIO_REPORT_EXPORTED', baseName, `format=${format}`);
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.json"`);
      res.json({ provenance, portfolio });
      return;
    }
    if (format === 'md' || format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.md"`);
      res.send(generatePolicyPortfolioMarkdownReport(portfolio, provenance));
      return;
    }
    res.status(400).json({ message: '지원 포맷: md, json' });
  });

  // 8-3. 상시 점검 운영 리포트 (추이 · 상태 이탈 Drift · 개선과제 · 증적 만료 캘린더 · 에이전트 가동성)
  router.get('/reports/continuous', authorize(...ALL_ROLES), async (req, res) => {
    const latestRun = store.getLatestEvaluationRun();
    if (!latestRun) {
      res.status(404).json({ message: '상시 점검 리포트를 생성할 평가 결과가 없습니다.' });
      return;
    }

    const rawDays = Number(req.query.days ?? 30);
    const periodDays = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.round(rawDays))) : 30;
    const format = String(req.query.format ?? 'xlsx').toLowerCase();

    agentManager?.markStaleAgentsOffline();
    if (store.listActionItems().length === 0) {
      syncActionItemsFromEvaluation(store, latestRun);
    }

    const now = new Date();
    const startMs = now.getTime() - periodDays * 24 * 60 * 60 * 1000;
    const allTrend = store.listEvaluationRuns(200);
    const inPeriod = allTrend.filter((t) => Date.parse(t.executedAt) >= startMs);
    // 기간 내 가장 오래된 평가를 기준선으로 사용 (단일 건이면 직전 평가로 폴백)
    const baselineMeta =
      inPeriod.length >= 2
        ? inPeriod[inPeriod.length - 1]
        : allTrend.length >= 2
          ? allTrend[1]
          : null;
    const baselineRun = baselineMeta ? store.getEvaluationRunById(baselineMeta.id) : null;

    let auditChainValid = true;
    const auditInfo = store.getAuditExportInfo();
    if (auditInfo.mode === 'file') {
      try {
        const verified = verifyAuditExport(auditInfo.file);
        const dbLast = store.getLastAuditLogId();
        auditChainValid = verified.ok && (verified.lastId ?? 0) >= dbLast;
      } catch {
        auditChainValid = false;
      }
    }

    const report = buildContinuousOpsReport({
      periodDays,
      now,
      latestRun,
      baselineRun,
      trend: allTrend,
      posture: store.getCurrentPosture(),
      agents: store.listAgents(),
      agentReports: store.listAgentReports(200),
      actions: store.listActionItems(),
      lawChanges: store.listLawChangeSets(50),
      proposals: store.getProposals(),
      auditChainValid,
      provenance: buildProvenance(store, latestRun),
    });

    const baseName = `AuditPulse-ContinuousOps-${periodDays}d-${now.toISOString().slice(0, 10)}`;
    store.addAuditLog(actorName(req), 'CONTINUOUS_REPORT_EXPORTED', latestRun.id, `days=${periodDays}, format=${format}`);

    try {
      if (format === 'xlsx' || format === 'excel') {
        const buf = await generateContinuousOpsExcel(report);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.xlsx"`);
        res.send(buf);
        return;
      }
      if (format === 'md' || format === 'markdown') {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.md"`);
        res.send(generateContinuousOpsMarkdown(report));
        return;
      }
      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.json"`);
        res.json(report);
        return;
      }
      res.status(400).json({ message: '지원 포맷: xlsx, md, json' });
    } catch (err) {
      res.status(500).json({ message: `상시 점검 리포트 생성 중 오류 발생: ${(err as Error).message}` });
    }
  });

  // 9-a. 리포트 상단 종합 분석 코멘트 조회 / 저장 / Claude AI 자동 생성 (?frameworkId= 선택)
  router.get('/reports/:evalId/analysis', authorize(...ALL_ROLES), (req, res) => {
    const run =
      req.params.evalId === 'latest' ? store.getLatestEvaluationRun() : store.getEvaluationRunById(String(req.params.evalId));
    if (!run) {
      res.status(404).json({ message: '평가 결과를 찾을 수 없습니다.' });
      return;
    }
    const fwId = typeof req.query.frameworkId === 'string' && req.query.frameworkId.trim() && req.query.frameworkId !== 'all'
      ? req.query.frameworkId.trim()
      : undefined;
    const analysis = loadReportAnalysis(store, run.id, fwId);
    res.json({ evaluationId: run.id, frameworkId: fwId ?? 'all', analysis });
  });

  router.put('/reports/:evalId/analysis', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const run =
      req.params.evalId === 'latest' ? store.getLatestEvaluationRun() : store.getEvaluationRunById(String(req.params.evalId));
    if (!run) {
      res.status(404).json({ message: '평가 결과를 찾을 수 없습니다.' });
      return;
    }
    const fwId = typeof req.query.frameworkId === 'string' && req.query.frameworkId.trim() && req.query.frameworkId !== 'all'
      ? req.query.frameworkId.trim()
      : undefined;
    const parsed = validateReportAnalysisInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const saved = saveReportAnalysis(
      store,
      run.id,
      { ...parsed.value, source: 'MANUAL', frameworkId: fwId },
      actorName(req),
    );
    store.addAuditLog(actorName(req), 'REPORT_ANALYSIS_UPDATED', run.id, `source=MANUAL, framework=${fwId ?? 'all'}`);
    res.json({ evaluationId: run.id, frameworkId: fwId ?? 'all', analysis: saved });
  });

  router.post('/reports/:evalId/analysis/generate', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const run =
      req.params.evalId === 'latest' ? store.getLatestEvaluationRun() : store.getEvaluationRunById(String(req.params.evalId));
    if (!run) {
      res.status(404).json({ message: '평가 결과를 찾을 수 없습니다.' });
      return;
    }
    const fwId = typeof req.query.frameworkId === 'string' && req.query.frameworkId.trim() && req.query.frameworkId !== 'all'
      ? req.query.frameworkId.trim()
      : undefined;
    const weeklyDelta = store.getPeriodDelta(7);
    const posture = store.getCurrentPosture() ?? undefined;

    let targetRun = run;
    let scopeLabel: string | undefined;
    let fwSummaries: Array<{ shortName: string; complianceRate: number; delta?: number | null }>;
    if (fwId) {
      const pack = getFrameworkPack(fwId);
      if (!pack) {
        res.status(404).json({ message: `프레임워크 팩을 찾을 수 없습니다: ${fwId}` });
        return;
      }
      const view = evaluateFrameworkFromRun(pack, run, posture);
      targetRun = projectFrameworkViewToEvaluationRun(view, run);
      scopeLabel = `${pack.manifest.shortName} (${pack.manifest.name})`;
      fwSummaries = [
        {
          shortName: pack.manifest.shortName,
          complianceRate: view.summary.complianceRate,
          delta: weeklyDelta.hasBaseline ? weeklyDelta.frameworkDeltas[pack.manifest.id]?.delta ?? null : null,
        },
      ];
    } else {
      fwSummaries = listFrameworkPacks().map((pack) => {
        const proj = evaluateFrameworkFromRun(pack, run, posture);
        return {
          shortName: pack.manifest.shortName,
          complianceRate: proj.summary.complianceRate,
          delta: weeklyDelta.hasBaseline ? weeklyDelta.frameworkDeltas[pack.manifest.id]?.delta ?? null : null,
        };
      });
    }

    const gen = await generateClaudeReportAnalysis(targetRun, weeklyDelta, fwSummaries, { scopeLabel });
    if (!gen.ok) {
      res.status(gen.status).json({ message: gen.message });
      return;
    }
    const saved = saveReportAnalysis(
      store,
      run.id,
      {
        summary: gen.value.summary,
        keyRisks: gen.value.keyRisks,
        recommendations: gen.value.recommendations,
        source: 'CLAUDE',
        model: gen.value.model,
        frameworkId: fwId,
      },
      actorName(req),
    );
    store.addAuditLog(actorName(req), 'REPORT_ANALYSIS_GENERATED', run.id, `source=CLAUDE, framework=${fwId ?? 'all'}, model=${gen.value.model}`);
    res.json({ evaluationId: run.id, frameworkId: fwId ?? 'all', analysis: saved });
  });

  // 9. 멀티포맷 리포트 다운로드 (PDF / Excel / CSV / JSON / Markdown, ?frameworkId= 선택)
  router.get('/reports/:evalId', authorize(...ALL_ROLES), async (req, res) => {
    const format = String(req.query.format ?? 'pdf').toLowerCase();
    const fwId = typeof req.query.frameworkId === 'string' && req.query.frameworkId.trim() && req.query.frameworkId !== 'all'
      ? req.query.frameworkId.trim()
      : undefined;
    const run =
      req.params.evalId === 'latest' ? store.getLatestEvaluationRun() : store.getEvaluationRunById(String(req.params.evalId));

    if (!run) {
      res.status(404).json({ message: '리포트를 생성할 평가 결과가 없습니다.' });
      return;
    }

    const lawBaselines = store.getLawBaselines();
    const provenance = buildProvenance(store, run);
    const posture = store.getCurrentPosture() ?? undefined;

    let targetRun = run;
    let selectedPack = fwId ? getFrameworkPack(fwId) : null;
    if (fwId && !selectedPack) {
      res.status(404).json({ message: `프레임워크 팩을 찾을 수 없습니다: ${fwId}` });
      return;
    }
    if (selectedPack) {
      const view = evaluateFrameworkFromRun(selectedPack, run, posture);
      targetRun = projectFrameworkViewToEvaluationRun(view, run);
    }

    const safeFwSlug = selectedPack ? selectedPack.manifest.id.replace(/[^a-zA-Z0-9_-]/g, '') : 'ALL';
    const baseName = `AuditPulse-${safeFwSlug}-${run.id}`;

    try {
      if (format === 'pdf') {
        const analysis =
          req.query.includeAnalysis === 'false'
            ? null
            : loadReportAnalysis(store, run.id, fwId) ?? (fwId ? null : loadReportAnalysis(store, run.id));
        const weeklyDelta = store.getPeriodDelta(7);
        const frameworks: PdfFrameworkRow[] = listFrameworkPacks().map((pack) => {
          const proj = evaluateFrameworkFromRun(pack, run, posture);
          return {
            id: pack.manifest.id,
            shortName: pack.manifest.shortName,
            name: pack.manifest.name,
            jurisdiction: pack.manifest.jurisdiction,
            complianceRate: proj.summary.complianceRate,
            passCount: proj.summary.passCount,
            warnCount: proj.summary.warnCount,
            failCount: proj.summary.failCount + proj.summary.partialCount,
            unknownCount: proj.summary.unknownCount ?? 0,
            delta: weeklyDelta.hasBaseline ? weeklyDelta.frameworkDeltas[pack.manifest.id]?.delta ?? null : null,
          };
        });
        const pdfWeeklyDelta =
          selectedPack && weeklyDelta.hasBaseline
            ? {
                ...weeklyDelta,
                complianceRateDelta: weeklyDelta.frameworkDeltas[selectedPack.manifest.id]?.delta ?? null,
                passDelta: null,
                failDelta: null,
                warnDelta: null,
              }
            : weeklyDelta;
        const pdfBuffer = await generatePdfReport(targetRun, lawBaselines, provenance, {
          analysis,
          weeklyDelta: pdfWeeklyDelta,
          frameworks,
          hideFrameworkTable: Boolean(selectedPack),
          reportTitle: selectedPack ? `AuditPulse ${selectedPack.manifest.shortName} 진단 리포트` : undefined,
          domainHeading: selectedPack ? `${selectedPack.manifest.shortName} 영역별 준수 현황` : undefined,
        });
        store.addAuditLog(actorName(req), 'REPORT_EXPORTED', run.id, `format=PDF, framework=${fwId ?? 'all'}, hasAnalysis=${Boolean(analysis)}`);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.pdf"`);
        res.send(pdfBuffer);
        return;
      }

      if (format === 'xlsx' || format === 'excel') {
        const xlsxBuffer = await generateExcelReport(targetRun, lawBaselines, provenance);
        store.addAuditLog(actorName(req), 'REPORT_EXPORTED', run.id, `format=XLSX, framework=${fwId ?? 'all'}`);
        res.setHeader(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.xlsx"`);
        res.send(xlsxBuffer);
        return;
      }

      if (format === 'csv') {
        const csv = generateCsvReport(targetRun);
        store.addAuditLog(actorName(req), 'REPORT_EXPORTED', run.id, `format=CSV, framework=${fwId ?? 'all'}`);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.csv"`);
        res.send(csv);
        return;
      }

      if (format === 'md' || format === 'markdown') {
        const md = generateMarkdownReport(targetRun, lawBaselines, provenance);
        store.addAuditLog(actorName(req), 'REPORT_EXPORTED', run.id, `format=MARKDOWN, framework=${fwId ?? 'all'}`);
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.md"`);
        res.send(md);
        return;
      }

      if (format === 'json') {
        const json = generateJsonReport(targetRun, lawBaselines, provenance);
        store.addAuditLog(actorName(req), 'REPORT_EXPORTED', run.id, `format=JSON, framework=${fwId ?? 'all'}`);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.json"`);
        res.send(json);
        return;
      }

      res.status(400).json({ message: '지원 포맷: pdf, xlsx, csv, json, md' });
    } catch (err) {
      res.status(500).json({ message: `리포트 생성 중 오류 발생: ${(err as Error).message}` });
    }
  });

  // 9-0. Claude API(LLM) 설정. API 키는 AES-256-GCM(APENC1)으로 암호화 저장하며 GET 응답에는 마스킹만 반환한다.
  router.get('/settings/llm', authorize(...ALL_ROLES), (req, res) => {
    const keyStatus = getLlmApiKeyStatus(store);
    const isAdmin = req.actor?.role === 'SYSTEM_ADMIN';
    res.json({
      ...getRuntimeLlmSettings(),
      apiKeyConfigured: keyStatus.configured,
      apiKeySource: keyStatus.source,
      apiKeyMasked: isAdmin ? keyStatus.masked : '',
      usage: getLlmUsage(store),
    });
  });

  router.put('/settings/llm', authorize('SYSTEM_ADMIN'), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const before = getRuntimeLlmSettings();
    const saved = saveLlmSettings(store, body);
    let keyNote = '';
    if (body.clearApiKey === true) {
      clearLlmApiKey(store);
      keyNote = ' apiKey=CLEARED';
    } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
      const rawKey = body.apiKey.trim();
      if (rawKey.length < 10 || rawKey.length > 512) {
        res.status(400).json({ message: '유효하지 않은 Claude API 키 길이입니다.' });
        return;
      }
      saveLlmApiKey(store, rawKey);
      keyNote = ' apiKey=UPDATED_ENCRYPTED';
    }
    store.addAuditLog(
      actorName(req),
      'LLM_SETTINGS_CHANGED',
      'llm',
      `enabled=${saved.enabled} model=${saved.model} effort=${saved.effort} allowCompanyData=${before.allowCompanyData}->${saved.allowCompanyData}${keyNote}`,
    );
    const keyStatus = getLlmApiKeyStatus(store);
    res.json({
      ...saved,
      apiKeyConfigured: keyStatus.configured,
      apiKeySource: keyStatus.source,
      apiKeyMasked: keyStatus.masked,
      usage: getLlmUsage(store),
    });
  });

  // 9-0-1. 법령 조문 × 회사 설정 현황 대조 분석(AI 보조): 조문별 부합 여부와 체크포인트
  router.post('/analysis/law-gap', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const settings = getRuntimeLlmSettings();
    if (!apiKeyPresent() || !settings.enabled) {
      res.status(409).json({ message: 'Claude API 키(ANTHROPIC_API_KEY)가 없거나 LLM 기능이 꺼져 있습니다. 설정을 확인하세요.' });
      return;
    }
    if (!settings.allowCompanyData) {
      res.status(409).json({
        message:
          '회사 현황 전송이 허용되지 않았습니다. 이 분석은 설정값·판정 결과(회사명·증적 파일·개인정보 제외)를 Claude API로 전송합니다. 설정에서 allowCompanyData를 켠 뒤 실행하세요.',
      });
      return;
    }
    const run = store.getLatestEvaluationRun();
    if (!run) {
      res.status(404).json({ message: '먼저 평가를 실행하세요.' });
      return;
    }
    const lawIds = Array.isArray(req.body?.lawIds) ? (req.body.lawIds as unknown[]).map(String) : undefined;
    const report = await runLawGapAnalysis(store, run, { lawIds });
    store.saveAnalysisReport(report);
    store.addAuditLog(actorName(req), 'LAW_GAP_ANALYSIS_RUN', report.id, `laws=${report.lawsAnalyzed.join(',')} articles=${report.articles.length}`);
    res.json(report);
  });

  // 법령 점검 템플릿(회사 무관 공통본): 생성은 Claude(공개 법령·규칙 정의만 전송), 승인 후 모든 회사가 공유
  router.get('/templates', authorize(...ALL_ROLES), (req, res) => {
    res.json({
      templates: listTemplates().map((t) => ({
        lawId: t.lawId,
        draft: t.draft && { versionKey: t.draft.versionKey, generatedAt: t.draft.generatedAt, articles: t.draft.articles.length, model: t.draft.model },
        approved: t.approved && { versionKey: t.approved.versionKey, approvedBy: t.approved.approvedBy, approvedAt: t.approved.approvedAt, articles: t.approved.articles.length },
      })),
    });
  });

  router.get('/templates/:lawId', authorize(...ALL_ROLES), (req, res) => {
    const kind = req.query.kind === 'approved' ? 'approved' : 'draft';
    const t = readTemplate(String(req.params.lawId), kind);
    if (!t) {
      res.status(404).json({ message: '템플릿이 없습니다.' });
      return;
    }
    res.json(t);
  });

  router.post('/templates/generate', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    if (!apiKeyPresent() || !getRuntimeLlmSettings().enabled) {
      res.status(409).json({ message: 'Claude API 키(ANTHROPIC_API_KEY)가 없거나 LLM 기능이 꺼져 있습니다.' });
      return;
    }
    const requested = Array.isArray(req.body?.lawIds) ? (req.body.lawIds as unknown[]).map(String) : null;
    const lawIds = requested ?? store.getLawBaselines().map((b) => b.lawId);
    const results = [];
    for (const lawId of lawIds) {
      const r = await generateLawTemplate(store, lawId);
      results.push({ lawId, modelCalls: r.modelCalls, reusedArticles: r.reusedArticles, generatedArticles: r.generatedArticles, errors: r.errors });
    }
    store.addAuditLog(actorName(req), 'LAW_TEMPLATE_GENERATED', lawIds.join(','), JSON.stringify(results.map((r) => [r.lawId, r.generatedArticles, r.reusedArticles])));
    res.json({ results });
  });

  router.post('/templates/:lawId/approve', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const t = approveTemplate(String(req.params.lawId), actorName(req));
    if (!t) {
      res.status(404).json({ message: '승인할 템플릿 초안이 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'LAW_TEMPLATE_APPROVED', t.lawId, t.versionKey);
    res.json(t);
  });

  // 회사별 점검 체크리스트: 승인된 템플릿에 규칙 엔진 판정을 채운다(LLM 호출 없음)
  router.get('/checklist', authorize(...AUDIT_READ_ROLES), (req, res) => {
    const run = store.getLatestEvaluationRun();
    if (!run) {
      res.status(404).json({ message: '먼저 평가를 실행하세요.' });
      return;
    }
    const includeDraft = req.query.includeDraft === 'true';
    const templates = listTemplates()
      .map((t) => t.approved ?? (includeDraft ? t.draft : null))
      .filter((t): t is NonNullable<typeof t> => !!t);
    if (templates.length === 0) {
      res.status(404).json({ message: '승인된 법령 점검 템플릿이 없습니다. 템플릿을 생성·승인하세요.' });
      return;
    }
    const checklist = fillTemplates(templates, run, new Date(), buildProvenance(store, run));
    if (String(req.query.format ?? 'json') === 'md') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="AuditPulse-checklist-${run.id}.md"`);
      res.send(checklistToMarkdown(checklist, run.companyName));
      return;
    }
    res.json(checklist);
  });

  router.get('/analysis/reports', authorize(...ALL_ROLES), (req, res) => {
    res.json({ reports: store.listAnalysisReports(20) });
  });

  router.get('/analysis/reports/:id', authorize(...ALL_ROLES), (req, res) => {
    const report = store.getAnalysisReport(String(req.params.id));
    if (!report) {
      res.status(404).json({ message: '분석 리포트를 찾을 수 없습니다.' });
      return;
    }
    if (String(req.query.format ?? 'json') === 'md') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="AuditPulse-law-gap-${report.id}.md"`);
      res.send(lawGapReportToMarkdown(report));
      return;
    }
    res.json(report);
  });

  // 9-1. 통제항목 커버리지: docs/ismsp-controls.csv(공식 목록)가 있을 때 마스터 대비 규칙·자동수집 현황 계산
  router.get('/coverage', authorize(...ALL_ROLES), (req, res) => {
    res.json(computeCoverage(store.getAllRules(), loadControlMaster()));
  });

  // 10. 법령 기준, 활성 규칙, HITL 승인 대기 초안 조회
  router.get('/laws', authorize(...ALL_ROLES), (req, res) => {
    res.json({
      rulesetVersion: store.getMeta('ruleset_version', '2026.1.0'),
      lawBaselineVersion: store.getMeta('law_baseline_version', '2026-Q4-BASELINE'),
      baselines: store.getLawBaselines(),
      rules: store.getAllRules(),
      proposals: store.getProposals(),
    });
  });

  // 10-1. 로컬 Markdown 법령 원문 조회
  router.get('/laws/:lawId/markdown', authorize(...ALL_ROLES), (req, res) => {
    const doc = readLawMarkdownContent(String(req.params.lawId));
    if (!doc) {
      res.status(404).json({ message: '로컬 법령 Markdown 파일을 찾을 수 없습니다.' });
      return;
    }
    res.json(doc);
  });

  // 11. 법령 동기화 및 개정 감지(Diff) → 규칙 초안 생성
  router.post('/laws/sync', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const simulate = req.query.simulate === 'true' || req.body?.simulate === true;
    try {
      const result = await runLawSync(store, { simulate, actor: actorName(req) });
      if (result.detectedChanges > 0) {
        void notifier
          .dispatch({
            eventType: 'LAW_AMENDMENT',
            title: `법령 개정 감지 (${result.detectedChanges}건)`,
            summary: result.message,
            details: result.generatedProposals?.map((p) => `${p.lawName} ${p.changedArticle}: ${p.changeSummary}`) ?? [],
            dedupKey: `law-sync:${result.syncedAt.slice(0, 13)}`,
          })
          .catch(() => {});
      }
      res.json(result);
    } catch (err) {
      store.addAuditLog(actorName(req), 'LAW_SYNC_FAILED', 'law-sync', String(err));
      res.status(502).json({ message: `법령 동기화 실패: ${(err as Error).message}` });
    }
  });

  // 11-1. 감지된 법령 조문 변경 이력과 영향받는 규칙(영향도 리포트)
  router.get('/laws/changes', authorize(...ALL_ROLES), (req, res) => {
    res.json({ changeSets: store.listLawChangeSets(30) });
  });

  // 11-2. 규칙 초안 수동 편집 + 스키마 검증 (FR-LAW-007). 편집 후에야 needsManualEdit 초안을 승인할 수 있다.
  router.patch('/laws/proposals/:id', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const proposal = store.getProposalById(String(req.params.id));
    if (!proposal || proposal.status !== 'PENDING') {
      res.status(404).json({ message: '편집 가능한 (승인 대기) 규칙 초안을 찾을 수 없습니다.' });
      return;
    }
    const patch = (req.body ?? {}) as Partial<EvaluationRule>;
    const allowed: Array<keyof EvaluationRule> = [
      'title', 'severity', 'evaluation', 'applicability', 'evidenceRequirement', 'remediation', 'lawReferences',
    ];
    const edited: EvaluationRule = { ...proposal.proposedRule, status: 'DRAFT' };
    for (const key of allowed) {
      if (key in patch) (edited as unknown as Record<string, unknown>)[key] = patch[key];
    }
    const errors = validateRule(edited);
    if (errors.length > 0) {
      res.status(400).json({ message: '규칙 스키마 검증 실패', errors });
      return;
    }
    const updated = { ...proposal, proposedRule: edited, needsManualEdit: false, validationErrors: undefined };
    store.saveProposal(updated);
    store.addAuditLog(actorName(req), 'RULE_DRAFT_EDITED', edited.ruleId, `초안 ${proposal.id} 수동 편집(${Object.keys(patch).join(', ')})`);
    res.json({ proposal: updated });
  });

  // 12. HITL 승인 전 영향도 시뮬레이션 (Dry-Run)
  router.post('/laws/proposals/:id/dry-run', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const proposal = store.getProposalById(String(req.params.id));
    if (!proposal) {
      res.status(404).json({ message: '규칙 초안을 찾을 수 없습니다.' });
      return;
    }

    const posture = store.getCurrentPosture();
    const currentRun = store.getLatestEvaluationRun();
    const existingRules = store.getAllRules();
    const proposedActive = { ...proposal.proposedRule, status: 'ACTIVE' as const };
    const hasExisting = existingRules.some((r) => r.ruleId === proposal.proposedRule.ruleId);
    const simulatedRules = hasExisting
      ? existingRules.map((r) => (r.ruleId === proposal.proposedRule.ruleId ? proposedActive : r))
      : [...existingRules, proposedActive];

    const simulated = runDeterministicEvaluation({
      posture,
      rules: simulatedRules,
      trigger: 'MANUAL',
      rulesetVersion: 'DRY-RUN',
      lawBaselineVersion: store.getMeta('law_baseline_version'),
      previousComplianceRate: currentRun?.summary.complianceRate ?? null,
    });

    const targetResult = simulated.results.find((r) => r.ruleId === proposal.proposedRule.ruleId);
    const beforeResult = currentRun?.results.find((r) => r.ruleId === proposal.proposedRule.ruleId);

    res.json({
      proposalId: proposal.id,
      currentComplianceRate: currentRun?.summary.complianceRate ?? null,
      projectedComplianceRate: simulated.summary.complianceRate,
      deltaRate: simulated.summary.deltaRate,
      beforeStatus: beforeResult?.status ?? null,
      projectedStatus: targetResult?.status ?? null,
      projectedReason: targetResult?.reason ?? '',
    });
  });

  // 13. HITL 규칙 초안 승인 → ACTIVE 반영 → 자동 재평가
  router.post('/laws/proposals/:id/approve', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const proposal = store.getProposalById(String(req.params.id));
    if (!proposal || proposal.status !== 'PENDING') {
      res.status(404).json({ message: '승인 대기 중인 규칙 초안을 찾을 수 없습니다.' });
      return;
    }

    if (proposal.needsManualEdit) {
      res.status(409).json({
        message: '평가 조건을 자동으로 도출하지 못한 초안입니다. 규칙을 편집·검토(PATCH)한 뒤 승인하십시오.',
      });
      return;
    }
    const draftErrors = validateRule({ ...proposal.proposedRule, status: 'DRAFT' });
    if (draftErrors.length > 0) {
      res.status(400).json({ message: '규칙 스키마 검증 실패로 승인할 수 없습니다.', errors: draftErrors });
      return;
    }

    const now = new Date().toISOString();
    const activatedRule = {
      ...proposal.proposedRule,
      status: 'ACTIVE' as const,
      version: `${proposal.proposedRule.version.replace(/-draft.*/, '')}-rev${now.slice(5, 10).replace('-', '')}`,
    };

    store.upsertRule(activatedRule);
    const updatedProposal = {
      ...proposal,
      status: 'APPROVED' as const,
      reviewedBy: actorName(req),
      reviewedAt: now,
      reviewNote: typeof req.body?.note === 'string' ? req.body.note : '관리자 검토 후 승인 반영',
    };
    store.saveProposal(updatedProposal);

    const currentRulesetVer = store.getMeta('ruleset_version', `${now.slice(0, 4)}.1.0`);
    const verMatch = /^(\d+\.\d+)\.(\d+)$/.exec(currentRulesetVer);
    const newRulesetVer = verMatch
      ? `${verMatch[1]}.${Number(verMatch[2]) + 1}`
      : `${now.slice(0, 4)}.1.1`;
    store.setMeta('ruleset_version', newRulesetVer);
    store.addAuditLog(
      actorName(req),
      'RULE_PROPOSAL_APPROVED',
      activatedRule.ruleId,
      `초안 ${proposal.id} 승인 및 규칙셋 ${newRulesetVer} 활성화`,
    );

    const evaluation = monitor.executeEvaluation('RULE_APPROVED', actorName(req));
    res.json({ proposal: updatedProposal, rule: activatedRule, evaluation });
  });

  // 14. HITL 규칙 초안 반려
  router.post('/laws/proposals/:id/reject', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const proposal = store.getProposalById(String(req.params.id));
    if (!proposal || proposal.status !== 'PENDING') {
      res.status(404).json({ message: '승인 대기 중인 규칙 초안을 찾을 수 없습니다.' });
      return;
    }

    const updatedProposal = {
      ...proposal,
      status: 'REJECTED' as const,
      reviewedBy: actorName(req),
      reviewedAt: new Date().toISOString(),
      reviewNote: typeof req.body?.note === 'string' && req.body.note.trim() ? req.body.note.trim() : '관리자 반려',
    };
    store.saveProposal(updatedProposal);
    store.addAuditLog(actorName(req), 'RULE_PROPOSAL_REJECTED', proposal.id, updatedProposal.reviewNote);

    res.json({ proposal: updatedProposal });
  });

  // 15. 상시 분석 스케줄러 조회 및 설정
  router.get('/scheduler', authorize(...ALL_ROLES), (req, res) => {
    res.json(monitor.getStatus());
  });

  router.patch('/scheduler', authorize('SYSTEM_ADMIN'), (req, res) => {
    const { enabled, intervalSeconds } = req.body as { enabled?: boolean; intervalSeconds?: number };
    const status = monitor.configure({ enabled, intervalSeconds }, actorName(req));
    res.json(status);
  });

  // 데이터 인벤토리: 운영 시스템 목록과 연동(수집기) 추천. 인벤토리는 이 서버 안에서만 쓰이며 외부로 전송하지 않는다.
  router.get('/inventory', authorize(...ALL_ROLES), (req, res) => {
    const allSystems = store.listInventory();
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const tagFilter = typeof req.query.tag === 'string' ? req.query.tag.trim() : '';
    const includeEffective = req.query.include === 'effective' || Boolean(tagFilter);

    const defs = includeEffective ? store.listTagDefinitions(false) : [];
    const allTags = includeEffective ? store.listAssetTags() : [];
    const allScopes = includeEffective ? store.listAssetScopeDecisions() : [];
    const effectiveMap = new Map<string, ReturnType<typeof computeEffectiveAssetMetadata>>();
    if (includeEffective) {
      for (const s of allSystems) {
        effectiveMap.set(s.id, computeEffectiveAssetMetadata(s.id, allSystems, defs, allTags, allScopes));
      }
    }

    const filtered = allSystems.filter((s) => {
      if (statusFilter && s.managementStatus !== statusFilter) return false;
      if (tagFilter) {
        const eff = effectiveMap.get(s.id)!;
        const exprs = tagFilter.split(',').map((x) => x.trim()).filter(Boolean);
        if (!exprs.every((expr) => matchesTagFilter(eff, expr))) return false;
      }
      return true;
    });

    const effective: Record<string, ReturnType<typeof computeEffectiveAssetMetadata>> | undefined = includeEffective
      ? Object.fromEntries(filtered.map((s) => [s.id, effectiveMap.get(s.id)!]))
      : undefined;

    res.json({
      systems: filtered,
      types: SYSTEM_TYPES,
      environments: ENVIRONMENTS,
      managementStatuses: MANAGEMENT_STATUSES,
      ...(effective ? { effective } : {}),
    });
  });

  router.get('/inventory/recommendations', authorize(...ALL_ROLES), (req, res) => {
    res.json(recommendInventory(store.listInventory(), store.listAgents(), store.getLatestEvaluationRun()));
  });

  const saveInventory = (req: express.Request, res: express.Response, id?: string) => {
    const parsed = validateInventoryInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    if (parsed.value.parentId) {
      const existingSystems = store.listInventory();
      if (!existingSystems.some((s) => s.id === parsed.value.parentId)) {
        res.status(400).json({ message: '지정한 상위 시스템(parentId)을 찾을 수 없습니다.' });
        return;
      }
      if (id && detectParentCycle(id, parsed.value.parentId, existingSystems)) {
        res.status(400).json({ message: '상위 시스템(parentId)에 순환 참조가 발생합니다.' });
        return;
      }
    }
    try {
      const saved = store.saveInventorySystem(parsed.value, id);
      if (!saved) {
        res.status(404).json({ message: '시스템을 찾을 수 없습니다.' });
        return;
      }
      store.addAuditLog(actorName(req), id ? 'INVENTORY_UPDATED' : 'INVENTORY_ADDED', saved.id, `${saved.name} (${saved.type}, ${saved.environment}, ${saved.managementStatus})`);
      agentManager?.refreshAggregation(actorName(req)); // canonicalKey·상위 자산 변경에 따른 매핑·스코프 상속 반영
      res.status(id ? 200 : 201).json(saved);
    } catch {
      res.status(409).json({ message: '같은 이름의 시스템이 이미 있습니다.' });
    }
  };
  router.post('/inventory', authorize(...WRITE_POSTURE_ROLES), (req, res) => saveInventory(req, res));
  router.put('/inventory/:id', authorize(...WRITE_POSTURE_ROLES), (req, res) => saveInventory(req, res, String(req.params.id)));
  router.delete('/inventory/:id', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const before = store.listInventory().find((s) => s.id === id);
    if (!before || !store.deleteInventorySystem(id)) {
      res.status(404).json({ message: '시스템을 찾을 수 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'INVENTORY_DELETED', id, before.name);
    agentManager?.refreshAggregation(actorName(req)); // 매핑·상속 변경 반영
    res.json({ deleted: id });
  });

  // 15-b. 구조화 태그 · 커스텀 필드 사전
  router.get('/tag-definitions', authorize(...ALL_ROLES), (req, res) => {
    const onlyEnabled = req.query.enabled === 'true';
    res.json({
      definitions: store.listTagDefinitions(onlyEnabled),
      valueTypes: TAG_VALUE_TYPES,
      authorities: TAG_AUTHORITIES,
      scopeValues: SCOPE_VALUES,
    });
  });

  router.post('/tag-definitions', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const parsed = validateTagDefinitionInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    if (store.getTagDefinition(parsed.value.key)) {
      res.status(409).json({ message: `이미 존재하는 태그 키입니다: ${parsed.value.key}` });
      return;
    }
    const created = store.upsertTagDefinition(parsed.value);
    store.addAuditLog(actorName(req), 'TAG_DEF_CREATED', created.key, `${created.label} (${created.valueType})`);
    res.status(201).json(created);
  });

  router.put('/tag-definitions/:key', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const key = String(req.params.key).trim().toLowerCase();
    const existing = store.getTagDefinition(key);
    if (!existing) {
      res.status(404).json({ message: '태그 정의를 찾을 수 없습니다.' });
      return;
    }
    const parsed = validateTagDefinitionInput(req.body, existing);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const updated = store.upsertTagDefinition(parsed.value);
    store.addAuditLog(actorName(req), 'TAG_DEF_UPDATED', updated.key, `${updated.label} (enabled=${updated.enabled})`);
    res.json(updated);
  });

  router.delete('/tag-definitions/:key', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const key = String(req.params.key).trim().toLowerCase();
    const existing = store.getTagDefinition(key);
    if (!existing) {
      res.status(404).json({ message: '태그 정의를 찾을 수 없습니다.' });
      return;
    }
    if (existing.category !== 'CUSTOM') {
      res.status(400).json({ message: '기본 내장 태그는 삭제할 수 없습니다.' });
      return;
    }
    store.deleteTagDefinition(key);
    store.addAuditLog(actorName(req), 'TAG_DEF_DELETED', key, existing.label);
    res.json({ deleted: key });
  });

  // 15-c. 자산 유효 메타데이터(상속·우선순위·Drift) / 태그 / 프레임워크 스코프
  router.get('/inventory/:id/effective', authorize(...ALL_ROLES), (req, res) => {
    const id = String(req.params.id);
    const systems = store.listInventory();
    const asset = systems.find((s) => s.id === id);
    if (!asset) {
      res.status(404).json({ message: '시스템을 찾을 수 없습니다.' });
      return;
    }
    const defs = store.listTagDefinitions(false);
    const allTags = store.listAssetTags();
    const allScopes = store.listAssetScopeDecisions();
    const effective = computeEffectiveAssetMetadata(id, systems, defs, allTags, allScopes);
    const ownTags = allTags.filter((t) => t.assetId === id);
    const ownScopes = allScopes.filter((s) => s.assetId === id);
    res.json({ asset, effective, ownTags, ownScopes });
  });

  router.put('/inventory/:id/tags', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const systems = store.listInventory();
    const asset = systems.find((s) => s.id === id);
    if (!asset) {
      res.status(404).json({ message: '시스템을 찾을 수 없습니다.' });
      return;
    }
    const rawTags = (req.body as { tags?: Record<string, unknown> } | undefined)?.tags;
    if (!rawTags || typeof rawTags !== 'object' || Array.isArray(rawTags)) {
      res.status(400).json({ message: 'tags 객체({ key: value })가 필요합니다.' });
      return;
    }
    const defs = store.listTagDefinitions(false);
    const defByKey = new Map(defs.map((d) => [d.key, d]));
    const validated: Array<{ key: string; value: TagValue }> = [];
    for (const [k, rawVal] of Object.entries(rawTags)) {
      if (rawVal === null || rawVal === undefined || rawVal === '' || (Array.isArray(rawVal) && rawVal.length === 0)) {
        continue;
      }
      const def = defByKey.get(k);
      if (!def) {
        res.status(400).json({ message: `사전에 등록되지 않은 태그 키입니다: ${k}. 먼저 커스텀 필드를 추가하세요.` });
        return;
      }
      const check = validateTagValue(def, rawVal, asset.type);
      if (!check.ok) {
        res.status(400).json({ message: check.message });
        return;
      }
      validated.push({ key: def.key, value: check.value });
    }
    store.replaceManagedAssetTags(id, validated, actorName(req));
    store.addAuditLog(actorName(req), 'ASSET_TAGS_UPDATED', id, `${asset.name}: ${validated.map((v) => v.key).join(', ') || '(비어 있음)'}`);
    const effective = computeEffectiveAssetMetadata(id, systems, defs, store.listAssetTags(), store.listAssetScopeDecisions());
    res.json({ effective });
  });

  router.put('/inventory/:id/scopes/:frameworkId', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const frameworkId = String(req.params.frameworkId).trim();
    if (!frameworkId || frameworkId.length > 64) {
      res.status(400).json({ message: '유효한 frameworkId가 필요합니다.' });
      return;
    }
    const asset = store.listInventory().find((s) => s.id === id);
    if (!asset) {
      res.status(404).json({ message: '시스템을 찾을 수 없습니다.' });
      return;
    }
    const parsed = validateScopeDecisionInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const saved = store.upsertAssetScopeDecision({
      assetId: id,
      frameworkId,
      scope: parsed.value.scope,
      rationale: parsed.value.rationale,
      approvedBy: actorName(req),
      reviewBy: parsed.value.reviewBy,
    });
    store.addAuditLog(actorName(req), 'ASSET_SCOPE_UPDATED', `${id}:${frameworkId}`, `${asset.name} -> ${saved.scope}`);
    agentManager?.refreshAggregation(actorName(req)); // 스코프 변경을 에이전트 집계에 즉시 반영
    res.json(saved);
  });

  router.delete('/inventory/:id/scopes/:frameworkId', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const frameworkId = String(req.params.frameworkId).trim();
    const deleted = store.deleteAssetScopeDecision(id, frameworkId);
    if (!deleted) {
      res.status(404).json({ message: '스코프 결정을 찾을 수 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'ASSET_SCOPE_DELETED', `${id}:${frameworkId}`, '직접 설정 삭제(상위 상속으로 복귀)');
    agentManager?.refreshAggregation(actorName(req));
    res.json({ deleted: `${id}:${frameworkId}` });
  });

  // 15-d. 수집기 연결 설정 (민감 필드 AES-256-GCM 암호화 저장, 응답은 항상 마스킹)
  router.get('/collector-configs/schemas', authorize(...COMPLIANCE_ROLES), (_req, res) => {
    res.json({
      schemas: COLLECTOR_PROVIDER_SCHEMAS,
      encryptionMode: 'AES-256-GCM (APENC1)',
      masterKeyConfigured: Boolean(process.env.EVIDENCE_ENCRYPTION_KEY?.trim()),
    });
  });

  router.get('/collector-configs', authorize(...COMPLIANCE_ROLES), (_req, res) => {
    const configs = store.listCollectorConfigs().map((c) => toPublicCollectorConfig(c, store.dataDir));
    res.json({ configs, schemas: COLLECTOR_PROVIDER_SCHEMAS });
  });

  router.post('/collector-configs', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const prepared = prepareCollectorConfigSave(req.body, store.dataDir);
    if (!prepared.ok) {
      res.status(400).json({ message: prepared.message });
      return;
    }
    try {
      const saved = store.saveCollectorConfig(prepared.value);
      if (!saved) {
        res.status(500).json({ message: '수집기 설정 저장에 실패했습니다.' });
        return;
      }
      store.addAuditLog(
        actorName(req),
        'COLLECTOR_CONFIG_CREATED',
        saved.id,
        `${saved.name} (${saved.provider}, secrets=[${prepared.changedSecretKeys.join(',')}])`,
      );
      res.status(201).json(toPublicCollectorConfig(saved, store.dataDir));
    } catch {
      res.status(409).json({ message: '같은 이름의 수집기 설정이 이미 있습니다.' });
    }
  });

  router.put('/collector-configs/:id', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const existing = store.getCollectorConfig(id);
    if (!existing) {
      res.status(404).json({ message: '수집기 설정을 찾을 수 없습니다.' });
      return;
    }
    const prepared = prepareCollectorConfigSave(req.body, store.dataDir, existing);
    if (!prepared.ok) {
      res.status(400).json({ message: prepared.message });
      return;
    }
    try {
      const saved = store.saveCollectorConfig(prepared.value, id);
      if (!saved) {
        res.status(404).json({ message: '수집기 설정을 찾을 수 없습니다.' });
        return;
      }
      const detailParts = [`${saved.name} (${saved.provider}, enabled=${saved.enabled})`];
      if (prepared.changedSecretKeys.length > 0) detailParts.push(`updatedSecrets=[${prepared.changedSecretKeys.join(',')}]`);
      if (prepared.clearedSecretKeys.length > 0) detailParts.push(`clearedSecrets=[${prepared.clearedSecretKeys.join(',')}]`);
      store.addAuditLog(actorName(req), 'COLLECTOR_CONFIG_UPDATED', saved.id, detailParts.join(', '));
      res.json(toPublicCollectorConfig(saved, store.dataDir));
    } catch {
      res.status(409).json({ message: '같은 이름의 수집기 설정이 이미 있습니다.' });
    }
  });

  router.delete('/collector-configs/:id', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const existing = store.getCollectorConfig(id);
    if (!existing || !store.deleteCollectorConfig(id)) {
      res.status(404).json({ message: '수집기 설정을 찾을 수 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'COLLECTOR_CONFIG_DELETED', id, `${existing.name} (${existing.provider})`);
    res.json({ deleted: id });
  });

  // 15-e. 자료/증적 요청 및 정기 리마인더 (메일/Slack)
  router.get('/data-requests', authorize(...ALL_ROLES), (req, res) => {
    const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
    res.json({
      requests: store.listDataRequests(status),
      categories: DATA_REQUEST_CATEGORIES,
      channels: DATA_REQUEST_CHANNELS,
      statuses: DATA_REQUEST_STATUSES,
    });
  });

  router.post('/data-requests', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const parsed = validateDataRequestInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const created = store.createDataRequest(parsed.value, actorName(req));
    store.addAuditLog(
      actorName(req),
      'DATA_REQUEST_CREATED',
      created.id,
      `title=${created.title}, to=${created.recipientName}, channel=${created.channel}, due=${created.dueDate}, every=${created.reminderIntervalHours}h`,
    );
    const sendNow = (req.body as { sendInitialNotification?: boolean } | undefined)?.sendInitialNotification !== false;
    let delivery = null;
    if (sendNow) {
      delivery = await sendDataRequestReminder(store, created, 'INITIAL', { notifier });
    }
    res.status(201).json({ request: store.getDataRequest(created.id) ?? created, delivery });
  });

  router.patch('/data-requests/:id', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const status = typeof body.status === 'string' ? (body.status as DataRequestStatus) : undefined;
    if (status && !DATA_REQUEST_STATUSES.includes(status)) {
      res.status(400).json({ message: `상태는 ${DATA_REQUEST_STATUSES.join(', ')} 중 하나여야 합니다.` });
      return;
    }
    if (status === 'APPROVED' && req.actor?.role === 'DOMAIN_OWNER') {
      res.status(403).json({ message: '승인(APPROVED)은 관리자만 가능합니다.' });
      return;
    }
    const reminderIntervalHours =
      body.reminderIntervalHours !== undefined && Number.isFinite(Number(body.reminderIntervalHours))
        ? Math.min(720, Math.max(0, Math.round(Number(body.reminderIntervalHours))))
        : undefined;
    const dueDate = typeof body.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.dueDate.trim()) ? body.dueDate.trim() : undefined;
    const responseNote = typeof body.responseNote === 'string' ? body.responseNote.trim().slice(0, 1000) : undefined;

    const updated = store.updateDataRequest(id, { status, responseNote, reminderIntervalHours, dueDate });
    if (!updated) {
      res.status(404).json({ message: '자료 요청을 찾을 수 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'DATA_REQUEST_UPDATED', id, `status=${updated.status}, every=${updated.reminderIntervalHours}h`);
    res.json({ request: updated });
  });

  router.delete('/data-requests/:id', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const cur = store.getDataRequest(id);
    if (!cur || !store.deleteDataRequest(id)) {
      res.status(404).json({ message: '자료 요청을 찾을 수 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'DATA_REQUEST_DELETED', id, cur.title);
    res.json({ deleted: id });
  });

  router.post('/data-requests/remind-due', authorize(...COMPLIANCE_ROLES), async (_req, res) => {
    const results = await processDueDataRequestReminders(store, { notifier });
    res.json({ processed: results.length, results });
  });

  router.post('/data-requests/:id/remind', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const id = String(req.params.id);
    const cur = store.getDataRequest(id);
    if (!cur) {
      res.status(404).json({ message: '자료 요청을 찾을 수 없습니다.' });
      return;
    }
    const delivery = await sendDataRequestReminder(store, cur, 'REMINDER', { notifier });
    res.json({ request: store.getDataRequest(id) ?? cur, delivery });
  });

  // 15-f. SMTP 이메일 설정 (비밀번호 AES-256-GCM 암호화 저장)
  router.get('/settings/email', authorize(...ALL_ROLES), (req, res) => {
    const isAdmin = req.actor?.role === 'SYSTEM_ADMIN' || req.actor?.role === 'COMPLIANCE_ADMIN';
    res.json(toPublicEmailSettings(loadEmailSettings(store), isAdmin));
  });

  router.put('/settings/email', authorize('SYSTEM_ADMIN'), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const saved = saveEmailSettings(store, body);
    const pwNote = body.clearPassword === true ? ' password=CLEARED' : typeof body.password === 'string' && body.password.trim() ? ' password=UPDATED' : '';
    store.addAuditLog(actorName(req), 'EMAIL_SETTINGS_UPDATED', 'smtp', `enabled=${saved.enabled} host=${saved.host || '-'}:${saved.port}${pwNote}`);
    res.json(toPublicEmailSettings(saved, true));
  });

  router.post('/settings/email/test', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const to = typeof (req.body as { to?: string } | undefined)?.to === 'string' ? (req.body as { to: string }).to.trim() : '';
    const result = await sendEmailMessage(store, {
      to,
      subject: '[AuditPulse] SMTP 이메일 발송 테스트',
      text: 'AuditPulse 자료 요청 및 정기 리마인더 이메일 설정 테스트입니다.',
    });
    res.status(result.status === 'FAILED' ? 400 : 200).json(result);
  });

  // 16. 감사 로그 조회
  // 감사 로그 내보내기 파일(JSON Lines)의 해시 체인 검증
  router.get('/audit-logs/verify', authorize(...AUDIT_READ_ROLES), (req, res) => {
    const info = store.getAuditExportInfo();
    if (info.mode !== 'file') {
      res.json({ mode: info.mode, checked: false, message: '파일 내보내기가 켜져 있지 않아 검증할 수 없습니다(AUDIT_LOG_EXPORT=file).' });
      return;
    }
    try {
      const result = verifyAuditExport(info.file);
      const dbLast = store.getLastAuditLogId();
      // 체인이 온전해도 끝부분이 잘렸을 수 있으므로 DB의 마지막 로그와 대조한다
      if (result.ok && (result.lastId ?? 0) < dbLast) {
        res.json({ mode: info.mode, file: info.file, checked: true, ...result, ok: false, reason: `DB의 마지막 감사 로그(id ${dbLast})가 파일에 없음(끝부분 삭제 또는 내보내기 중단 기간)` });
        return;
      }
      res.json({ mode: info.mode, file: info.file, checked: true, ...result });
    } catch {
      res.json({ mode: info.mode, file: info.file, checked: false, message: '내보내기 파일이 아직 없습니다.' });
    }
  });

  router.get('/audit-logs', authorize(...AUDIT_READ_ROLES), (req, res) => {
    res.json({ logs: store.getAuditLogs(100) });
  });

  // 16-1. 분산 에이전트 현황, 보수적 집계 결과, 최근 Protobuf 수신 로그 조회
  router.get('/agents', authorize(...ALL_ROLES), (req, res) => {
    agentManager?.markStaleAgentsOffline();
    const q = req.query;
    const num = (v: unknown, def: number, min: number, max: number): number | null => {
      if (v === undefined) return def;
      const n = Number(v);
      return Number.isInteger(n) && n >= min && n <= max ? n : null;
    };
    const topN = num(q.topN, DEFAULT_TOP_N, 1, MAX_TOP_N);
    const agentLimit = num(q.agentLimit, DEFAULT_AGENT_LIMIT, 1, MAX_AGENT_LIMIT);
    if (topN === null || agentLimit === null) {
      res.status(400).json({ message: `topN은 1~${MAX_TOP_N}, agentLimit은 1~${MAX_AGENT_LIMIT} 사이 정수여야 합니다.` });
      return;
    }
    const health = typeof q.health === 'string' && q.health ? q.health : undefined;
    if (health && !['online', 'degraded', 'offline'].includes(health)) {
      res.status(400).json({ message: 'health는 online, degraded, offline 중 하나여야 합니다.' });
      return;
    }
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const all = store.listAgents();
    const matched = sortAgentsAbnormalFirst(
      filterAgents(all, { q: str(q.q), health: health as HealthFilter | undefined, type: str(q.type), zone: str(q.zone), label: str(q.label) }),
    );
    const agents = matched.slice(0, agentLimit).map(({ sessionToken: _hidden, ...safe }) => safe);
    const aggregatedFacts = agentManager
      ? agentManager.getAggregatedFacts(str(q.frameworkId), topN)
      : [];
    const scopeSummary = agentManager ? agentManager.getScopeSummary() : null;
    const recentReports = store.listAgentReports(30);
    res.json({
      grpcPort: agentManager?.boundPort ?? Number(process.env.GRPC_PORT ?? 50051),
      protoPackage: 'auditpulse.agent.v1.AgentManager',
      agents,
      agentsMatched: matched.length,
      agentSummary: summarizeAgentFleet(all),
      aggregatedFacts,
      scopeSummary,
      recentReports,
    });
  });

  // 16-1a. 그룹 등록 토큰: 에이전트 일괄 등록 시 라벨(env·team 등)을 서버가 자동 부여한다. 토큰 원문은 발급 응답에서만 보인다.
  router.get('/agents/enrollment-tokens', authorize('SYSTEM_ADMIN', 'COMPLIANCE_ADMIN'), (_req, res) => {
    res.json({ tokens: store.listEnrollmentTokens() });
  });

  router.post('/agents/enrollment-tokens', authorize('SYSTEM_ADMIN'), (req, res) => {
    const parsed = validateEnrollmentTokenInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const token = generateGroupToken();
    const record = store.createEnrollmentToken({
      id: `etk-${crypto.randomBytes(4).toString('hex')}`,
      name: parsed.value.name,
      tokenSha256: hashToken(token),
      labels: parsed.value.labels,
      createdBy: actorName(req),
      expiresAt: parsed.value.expiresAt,
    });
    store.addAuditLog(
      actorName(req),
      'ENROLLMENT_TOKEN_CREATED',
      record.id,
      `${record.name} labels=${Object.keys(record.labels).join(',') || '-'} expires=${record.expiresAt ?? '없음'}`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ token, record, notice: '토큰 원문은 지금만 표시됩니다. 안전한 곳에 보관하세요.' });
  });

  router.delete('/agents/enrollment-tokens/:id', authorize('SYSTEM_ADMIN'), (req, res) => {
    const id = String(req.params.id);
    if (!store.revokeEnrollmentToken(id)) {
      res.status(404).json({ message: '폐기할 수 있는 토큰을 찾을 수 없습니다(없거나 이미 폐기됨).' });
      return;
    }
    store.addAuditLog(actorName(req), 'ENROLLMENT_TOKEN_REVOKED', id, '이후 신규 등록 차단(이미 등록된 에이전트의 세션은 유지)');
    res.json({ revoked: id });
  });

  // 16-1b. 태그 그룹별 집계 (그룹 개요 / 팩트별 그룹 상세, 최악 대상 Top N)
  router.get('/agents/groups', authorize(...ALL_ROLES), (req, res) => {
    if (!agentManager) {
      res.status(503).json({ message: '에이전트 매니저가 활성화되어 있지 않습니다.' });
      return;
    }
    let groupBy: string[] | undefined;
    if (typeof req.query.groupBy === 'string' && req.query.groupBy.trim()) {
      const parsed = validateGroupBy(req.query.groupBy.split(',').map((k) => k.trim()), store.listTagDefinitions(true));
      if (!parsed.ok) {
        res.status(400).json({ message: parsed.message });
        return;
      }
      groupBy = parsed.value;
    }
    const topNRaw = req.query.topN === undefined ? DEFAULT_TOP_N : Number(req.query.topN);
    if (!Number.isInteger(topNRaw) || topNRaw < 1 || topNRaw > MAX_TOP_N) {
      res.status(400).json({ message: `topN은 1~${MAX_TOP_N} 사이 정수여야 합니다.` });
      return;
    }
    const factKey = typeof req.query.factKey === 'string' && req.query.factKey.trim() ? req.query.factKey.trim() : undefined;
    const frameworkId = typeof req.query.frameworkId === 'string' && req.query.frameworkId.trim() ? req.query.frameworkId.trim() : undefined;
    res.json(agentManager.getGroupView({ groupBy, frameworkId, factKey, topN: topNRaw }));
  });

  router.get('/groups/config', authorize(...ALL_ROLES), (_req, res) => {
    res.json({
      groupBy: agentManager ? agentManager.getGroupBy() : DEFAULT_GROUP_BY,
      maxKeys: MAX_GROUP_BY_KEYS,
      availableKeys: store.listTagDefinitions(true).map((d) => ({ key: d.key, label: d.label })),
    });
  });

  router.put('/groups/config', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const parsed = validateGroupBy((req.body ?? {}).groupBy, store.listTagDefinitions(true));
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    agentManager?.setGroupBy(parsed.value);
    store.addAuditLog(actorName(req), 'GROUP_BY_UPDATED', 'group_by', parsed.value.join(','));
    res.json({ groupBy: parsed.value });
  });

  // 16-2. 특정 에이전트에 원격 즉시 수집 명령(COLLECT_NOW) 하달
  router.post('/agents/:agentId/collect-now', authorize(...COMPLIANCE_ROLES), (req, res) => {
    if (!agentManager) {
      res.status(503).json({ message: 'Agent Manager가 초기화되지 않았습니다.' });
      return;
    }
    try {
      const cmd = agentManager.queueCollectNow(String(req.params.agentId), actorName(req));
      res.json({ command: cmd });
    } catch (err) {
      res.status(404).json({ message: (err as Error).message });
    }
  });

  // 17. 샘플 설정 파일 조회 (원클릭 테스트용)
  router.get('/samples/:name', authorize(...ALL_ROLES), (req, res) => {
    const allowed: Record<string, string> = {
      'aws-json': 'aws-infra-sample.json',
      'infra-yaml': 'infra-config-sample.yaml',
    };
    const fileName = allowed[String(req.params.name)];
    if (!fileName) {
      res.status(404).json({ message: '샘플을 찾을 수 없습니다.' });
      return;
    }
    const samplePath = path.join(SAMPLES_DIR, fileName);
    if (!fs.existsSync(samplePath)) {
      res.status(404).json({ message: '샘플 파일이 존재하지 않습니다.' });
      return;
    }
    res.json({
      fileName,
      format: fileName.endsWith('.yaml') ? 'yaml' : 'json',
      content: fs.readFileSync(samplePath, 'utf-8'),
    });
  });

  // 18. 개선 과제 (Action Items, FR-EVL-006) — 멀티 프레임워크 동시 영향(impactedFrameworks) 포함
  const getImpactMap = () => buildRuleFrameworkImpactMap(listFrameworkPacks(), store.getAllRules());

  router.get('/actions', authorize(...ALL_ROLES), (_req, res) => {
    const latest = store.getLatestEvaluationRun();
    if (latest && store.listActionItems().length === 0) {
      syncActionItemsFromEvaluation(store, latest);
    }
    res.json(sortAndSummarizeActionItems(store.listActionItems(), undefined, getImpactMap()));
  });

  router.post('/actions/sync', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const latest = store.getLatestEvaluationRun();
    if (!latest) {
      res.status(404).json({ message: '동기화할 최신 평가 결과가 없습니다.' });
      return;
    }
    const syncResult = syncActionItemsFromEvaluation(store, latest);
    store.addAuditLog(
      actorName(req),
      'ACTION_ITEMS_SYNCED',
      latest.id,
      `생성=${syncResult.created}, 재오픈=${syncResult.reopened}, 자동해소=${syncResult.autoResolved}`,
    );
    res.json({ syncResult, ...sortAndSummarizeActionItems(store.listActionItems(), undefined, getImpactMap()) });
  });

  router.patch('/actions/:id', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const item = store.getActionItemById(String(req.params.id));
    if (!item) {
      res.status(404).json({ message: '개선 과제를 찾을 수 없습니다.' });
      return;
    }
    const body = (req.body ?? {}) as {
      status?: ActionItemStatus;
      assignee?: string;
      dueDate?: string;
      note?: string;
    };
    const allowedStatuses = new Set<ActionItemStatus>(['OPEN', 'IN_PROGRESS', 'RESOLVED']);
    if (body.status && !allowedStatuses.has(body.status)) {
      res.status(400).json({ message: 'status는 OPEN, IN_PROGRESS, RESOLVED 중 하나여야 합니다.' });
      return;
    }
    if (body.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.dueDate)) {
      res.status(400).json({ message: 'dueDate는 YYYY-MM-DD 형식이어야 합니다.' });
      return;
    }

    const now = new Date().toISOString();
    const nextStatus = body.status ?? item.status;
    const updated = {
      ...item,
      status: nextStatus,
      assignee: typeof body.assignee === 'string' ? body.assignee.trim().slice(0, 80) : item.assignee,
      dueDate: body.dueDate ?? item.dueDate,
      note: typeof body.note === 'string' ? body.note.slice(0, 500) : item.note,
      updatedAt: now,
      resolvedAt: nextStatus === 'RESOLVED' ? (item.resolvedAt ?? now) : null,
    };
    store.upsertActionItem(updated);
    store.addAuditLog(
      actorName(req),
      'ACTION_ITEM_UPDATED',
      updated.id,
      `rule=${updated.ruleId}, status=${updated.status}, assignee=${updated.assignee}, due=${updated.dueDate}`,
    );
    res.json({ item: updated, ...sortAndSummarizeActionItems(store.listActionItems(), undefined, getImpactMap()) });
  });

  // 18-1. 도메인팀 아키텍처 · 개인정보 흐름 요청 및 취합 (Domain Architecture Intake)
  router.get('/architecture/requests', authorize(...ALL_ROLES), (_req, res) => {
    const requests = store.listArchitectureRequests();
    const aggregation = buildArchitectureAggregation(requests);
    res.json({ requests, aggregation });
  });

  router.post('/architecture/requests', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const parsed = validateArchitectureRequestInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const record = createArchitectureRequestRecord(parsed.value, actorName(req));
    store.upsertArchitectureRequest(record);
    store.addAuditLog(
      actorName(req),
      'ARCH_REQUEST_CREATED',
      record.id,
      `team=${record.domainTeam}, owner=${record.owner}, due=${record.dueDate}, frameworks=${record.targetFrameworks.join(',')}`,
    );
    const requests = store.listArchitectureRequests();
    res.status(201).json({ request: record, requests, aggregation: buildArchitectureAggregation(requests) });
  });

  router.post('/architecture/requests/:id/submit', authorize(...WRITE_POSTURE_ROLES), (req, res) => {
    const existing = store.getArchitectureRequestById(String(req.params.id));
    if (!existing) {
      res.status(404).json({ message: '아키텍처 확인 요청을 찾을 수 없습니다.' });
      return;
    }
    const parsed = validateArchitectureSubmission(req.body, actorName(req));
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const now = new Date().toISOString();
    const updated = {
      ...existing,
      status: 'SUBMITTED' as const,
      updatedAt: now,
      submission: parsed.value,
      reviewNote: null,
    };
    store.upsertArchitectureRequest(updated);
    store.addAuditLog(
      actorName(req),
      'ARCH_SUBMISSION_RECEIVED',
      updated.id,
      `team=${updated.domainTeam}, service=${parsed.value.serviceName}, components=${parsed.value.components.length}, flows=${parsed.value.dataFlows.length}, vendors=${parsed.value.externalVendors.length}`,
    );
    const requests = store.listArchitectureRequests();
    res.json({ request: updated, requests, aggregation: buildArchitectureAggregation(requests) });
  });

  router.post('/architecture/requests/:id/review', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const existing = store.getArchitectureRequestById(String(req.params.id));
    if (!existing) {
      res.status(404).json({ message: '아키텍처 확인 요청을 찾을 수 없습니다.' });
      return;
    }
    if (!existing.submission) {
      res.status(409).json({ message: '도메인팀이 아직 아키텍처 명세를 제출하지 않아 검토할 수 없습니다.' });
      return;
    }
    const body = (req.body ?? {}) as { decision?: string; note?: string; syncToInventory?: boolean };
    const decision = String(body.decision ?? '').toUpperCase();
    if (decision !== 'APPROVE' && decision !== 'REQUEST_CHANGES') {
      res.status(400).json({ message: 'decision은 APPROVE 또는 REQUEST_CHANGES 여야 합니다.' });
      return;
    }
    const now = new Date().toISOString();
    const nextStatus = decision === 'APPROVE' ? ('APPROVED' as const) : ('CHANGES_REQUESTED' as const);
    const reviewNote =
      typeof body.note === 'string' && body.note.trim()
        ? body.note.trim().slice(0, 500)
        : decision === 'APPROVE'
          ? '보안팀 검토 후 승인 완료'
          : '아키텍처·개인정보 흐름 세부 항목 보완 필요';

    const updated = {
      ...existing,
      status: nextStatus,
      updatedAt: now,
      reviewedBy: actorName(req),
      reviewedAt: now,
      reviewNote,
    };
    store.upsertArchitectureRequest(updated);

    let syncedInventoryCount = 0;
    if (decision === 'APPROVE' && body.syncToInventory !== false) {
      const existingNames = new Set(store.listInventory().map((s) => s.name.toLowerCase()));
      const sub = existing.submission;
      for (const comp of sub.components) {
        const sysName = `${sub.serviceName}-${comp.name}`;
        if (existingNames.has(sysName.toLowerCase())) continue;
        const sysType = comp.role === 'DB' || comp.role === 'CACHE' ? 'DATABASE' : comp.role === 'WEB' || comp.role === 'API' ? 'WEB_APP' : 'OTHER';
        try {
          store.saveInventorySystem({
            name: sysName,
            type: sysType,
            environment: 'PROD',
            owner: existing.owner,
            hasPersonalData: comp.storesPersonalData,
            note: `[아키텍처 취합 승인] ${existing.domainTeam} / ${comp.techStack || comp.role}`,
          });
          existingNames.add(sysName.toLowerCase());
          syncedInventoryCount += 1;
        } catch {
          // 이름 충돌 시 건너뜀
        }
      }
    }

    store.addAuditLog(
      actorName(req),
      decision === 'APPROVE' ? 'ARCH_SUBMISSION_APPROVED' : 'ARCH_CHANGES_REQUESTED',
      updated.id,
      `team=${updated.domainTeam}, service=${existing.submission.serviceName}, syncedInventory=${syncedInventoryCount}`,
    );

    const requests = store.listArchitectureRequests();
    res.json({
      request: updated,
      syncedInventoryCount,
      requests,
      aggregation: buildArchitectureAggregation(requests),
    });
  });

  router.delete('/architecture/requests/:id', authorize(...COMPLIANCE_ROLES), (req, res) => {
    const id = String(req.params.id);
    const existing = store.getArchitectureRequestById(id);
    if (!existing || !store.deleteArchitectureRequest(id)) {
      res.status(404).json({ message: '아키텍처 확인 요청을 찾을 수 없습니다.' });
      return;
    }
    store.addAuditLog(actorName(req), 'ARCH_REQUEST_DELETED', id, `${existing.domainTeam} / ${existing.title}`);
    const requests = store.listArchitectureRequests();
    res.json({ deleted: id, requests, aggregation: buildArchitectureAggregation(requests) });
  });

  router.get('/architecture/report', authorize(...ALL_ROLES), (req, res) => {
    const requests = store.listArchitectureRequests();
    const aggregation = buildArchitectureAggregation(requests);
    const latestRun = store.getLatestEvaluationRun();
    const provenance = latestRun ? buildProvenance(store, latestRun) : undefined;
    const format = String(req.query.format ?? 'md').toLowerCase();
    const baseName = `AuditPulse-Architecture-${new Date().toISOString().slice(0, 10)}`;
    store.addAuditLog(actorName(req), 'ARCH_REPORT_EXPORTED', baseName, `format=${format}, requests=${requests.length}`);

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.json"`);
      res.json({ provenance, requests, aggregation });
      return;
    }
    if (format === 'md' || format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}.md"`);
      res.send(generateArchitectureMarkdownReport(aggregation, requests, provenance));
      return;
    }
    res.status(400).json({ message: '지원 포맷: md, json' });
  });

  // 19. 외부 알림(Slack / Webhook) 및 정기 리포트 발송 설정·이력 (FR-INP-007, FR-RPT-005)
  router.get('/notifications/settings', authorize(...ALL_ROLES), (req, res) => {
    const settings = loadNotificationSettings(store);
    const isAdmin = req.actor?.role === 'SYSTEM_ADMIN' || req.actor?.role === 'COMPLIANCE_ADMIN';
    res.json({
      ...settings,
      webhookUrl: isAdmin ? settings.webhookUrl : maskWebhookUrl(settings.webhookUrl),
      webhookConfigured: Boolean(settings.webhookUrl),
    });
  });

  router.put('/notifications/settings', authorize(...COMPLIANCE_ROLES), (req, res) => {
    try {
      const saved = saveNotificationSettings(store, (req.body ?? {}) as Partial<NotificationSettings>);
      store.addAuditLog(
        actorName(req),
        'NOTIFICATION_SETTINGS_UPDATED',
        saved.channelType,
        `enabled=${saved.enabled}, scheduledHours=${saved.scheduledReportIntervalHours}, url=${maskWebhookUrl(saved.webhookUrl) || '미설정'}`,
      );
      res.json({ ...saved, webhookConfigured: Boolean(saved.webhookUrl) });
    } catch (err) {
      res.status(400).json({ message: (err as Error).message });
    }
  });

  router.get('/notifications/history', authorize(...ALL_ROLES), (_req, res) => {
    res.json({ deliveries: store.listNotificationDeliveries(50) });
  });

  router.post('/notifications/test', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const record = await notifier.dispatch({
      eventType: 'TEST',
      title: 'AuditPulse 알림 채널 연결 테스트',
      summary: `${actorName(req)}님이 요청한 테스트 알림입니다. 개인정보 원문 없이 컴플라이언스 요약만 전송됩니다.`,
      details: ['채널 상태 정상 확인', `규칙셋 버전: ${store.getMeta('ruleset_version', '2026.3.0')}`],
      force: true,
    });
    store.addAuditLog(actorName(req), 'NOTIFICATION_TEST_SENT', record?.id ?? '-', `status=${record?.status ?? 'SKIPPED'}`);
    res.json({ delivery: record });
  });

  router.post('/notifications/send-report', authorize(...COMPLIANCE_ROLES), async (req, res) => {
    const latest = store.getLatestEvaluationRun();
    if (!latest) {
      res.status(404).json({ message: '발송할 최신 평가 결과가 없습니다.' });
      return;
    }
    const record = await notifier.sendEvaluationSummaryReport(latest, true);
    store.addAuditLog(actorName(req), 'SCHEDULED_REPORT_SENT', latest.id, `status=${record?.status ?? 'SKIPPED'}`);
    res.json({ delivery: record });
  });

  return router;
}
