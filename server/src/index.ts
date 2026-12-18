import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { AuditPulseStore } from './db.js';
import { ContinuousMonitor } from './scheduler.js';
import { AgentManagerCore } from './agentManager.js';
import { NotificationDispatcher } from './engine/notifications.js';
import { createApiRouter } from './routes.js';
import { createExternalAssetsRouter } from './externalAssets.js';
import { startLawSyncSchedule } from './engine/lawPipeline.js';
import { loadLlmSettings } from './engine/llm.js';
import { assertAuthConfigured, authenticate, parseApiTokens } from './auth.js';
import { CLIENT_DIST_DIR, REPO_ROOT } from './paths.js';

// 저장소 루트의 .env(Git 제외)를 읽는다. 이미 설정된 환경변수는 덮어쓰지 않는다.
try {
  process.loadEnvFile(path.join(REPO_ROOT, '.env'));
} catch {
  // .env 없음
}

const PORT = Number(process.env.PORT ?? 4000);
const GRPC_PORT = Number(process.env.GRPC_PORT ?? 50051);
const INTERVAL_SECONDS = Number(process.env.CONTINUOUS_INTERVAL_SECONDS ?? 300);

export function createApp(dataDir?: string) {
  const authConfig = parseApiTokens(process.env.AUDITPULSE_API_TOKENS);
  assertAuthConfigured(authConfig);
  const store = new AuditPulseStore(dataDir);
  loadLlmSettings(store);
  const notifier = new NotificationDispatcher(store);
  const monitor = new ContinuousMonitor(store, INTERVAL_SECONDS, notifier);
  const agentManager = new AgentManagerCore(store, monitor, undefined, notifier);
  monitor.start();

  // 30초마다 에이전트 Heartbeat 미응답(OFFLINE) 상태 점검
  const offlineChecker = setInterval(() => {
    agentManager.markStaleAgentsOffline();
  }, 30_000);
  offlineChecker.unref?.();

  const app = express();
  // CORS_ORIGINS(쉼표 구분)로 허용 오리진을 제한한다. 미설정 시 로컬 개발 오리진만 허용.
  const allowedOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:4000')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.use(cors({ origin: allowedOrigins }));
  app.use(express.json({ limit: '5mb' }));

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'AuditPulse-ISMS-P',
      scheduler: { ...monitor.getStatus(), grpcPort: agentManager.boundPort ?? GRPC_PORT },
    });
  });

  // 인증 실패(401)·권한 거부(403)를 감사 로그에 남긴다. 토큰 값은 기록하지 않으며, 같은 출처의 401은 1분에 한 번만 기록한다.
  const recentAuthFailures = new Map<string, number>();
  app.use('/api/v1', (req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode !== 401 && res.statusCode !== 403) return;
      try {
        if (res.statusCode === 401) {
          const key = `${req.ip}|${req.method} ${req.path}`;
          const now = Date.now();
          if (now - (recentAuthFailures.get(key) ?? 0) < 60_000) return;
          if (recentAuthFailures.size > 1000) recentAuthFailures.clear();
          recentAuthFailures.set(key, now);
          store.addAuditLog('UNAUTHENTICATED', 'AUTH_FAILED', `${req.method} ${req.path}`, `출처 ${req.ip ?? 'unknown'}`);
        } else {
          store.addAuditLog(req.actor?.name ?? 'UNKNOWN', 'PERMISSION_DENIED', `${req.method} ${req.path}`, `역할 ${req.actor?.role ?? 'UNKNOWN'}`);
        }
      } catch {
        // 감사 기록 실패가 응답에 영향을 주지 않게 한다
      }
    });
    next();
  });
  // 외부 시스템(CI/CD, Terraform, CMDB 등)용 최소 권한 자산 API (WEBHOOK_INGEST 암호화 시크릿으로 별도 인증)
  app.use('/api/v1/external/assets', createExternalAssetsRouter(store));
  app.use('/api/v1', authenticate(authConfig), createApiRouter(store, monitor, agentManager, notifier));

  // 빌드된 React 대시보드 정적 서빙 (프로덕션/단독 실행 지원)
  if (fs.existsSync(CLIENT_DIST_DIR)) {
    app.use(express.static(CLIENT_DIST_DIR));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(CLIENT_DIST_DIR, 'index.html'));
    });
  }

  return { app, store, monitor, agentManager, notifier };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const { app, agentManager, store } = createApp();
  app.listen(PORT, () => {
    console.log(`[AuditPulse] HTTP 대시보드/API 실행 중: http://localhost:${PORT}`);
    console.log(`[AuditPulse] 상시 자동 분석 주기: ${INTERVAL_SECONDS}초`);
  });

  // 법령 정기 자동 수집 (기본 24시간, LAW_SYNC_INTERVAL_HOURS=0 으로 비활성화)
  startLawSyncSchedule(store);

  agentManager
    .startGrpcServer(GRPC_PORT)
    .then((boundPort) => {
      console.log(`[AuditPulse] gRPC Agent Manager 실행 중: 0.0.0.0:${boundPort} (auditpulse.agent.v1)`);
    })
    .catch((err) => {
      console.error('[AuditPulse] gRPC Agent Manager 시작 실패:', err);
    });
}
