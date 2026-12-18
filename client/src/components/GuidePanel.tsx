import React from 'react';
import {
  ArrowRight,
  BookOpen,
  Code2,
  GitMerge,
  Lightbulb,
  ShieldCheck,
} from 'lucide-react';

export type GuideSection = 'manual' | 'process' | 'usecases' | 'api';

interface GuidePanelProps {
  section: GuideSection;
  onChangeSection: (section: GuideSection) => void;
  onNavigateTab: (tab: 'dashboard' | 'policy' | 'architecture' | 'actions' | 'posture' | 'inventory' | 'agents' | 'laws' | 'audit') => void;
}

const SECTION_TABS: Array<{ id: GuideSection; label: string; icon: React.ReactNode }> = [
  { id: 'manual', label: '매뉴얼', icon: <BookOpen size={14} /> },
  { id: 'process', label: '프로세스', icon: <GitMerge size={14} /> },
  { id: 'usecases', label: '유즈케이스', icon: <Lightbulb size={14} /> },
  { id: 'api', label: '외부 API', icon: <Code2 size={14} /> },
];

export const GuidePanel: React.FC<GuidePanelProps> = ({ section, onChangeSection, onNavigateTab }) => {
  return (
    <div className="section-stack">
      <div className="hero-card">
        <div className="flex-between" style={{ alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <div>
            <h3 className="card-title" style={{ color: '#ffffff', marginBottom: 6 }}>
              <ShieldCheck size={18} style={{ color: '#e5e5e5' }} /> AuditPulse 운영 가이드 · 프로세스 · 유즈케이스
            </h3>
            <p className="text-sm text-muted" style={{ margin: 0 }}>
              Collect Once, Comply Many — 한 번 수집한 공통 팩트로 ISMS-P · ISO 27001 · SOC 2 · PCI-DSS · 사내 사규를 동시 관리하는 실무 안내서입니다.
            </p>
          </div>
          <div className="btn-row" style={{ margin: 0 }}>
            {SECTION_TABS.map((t) => (
              <button
                key={t.id}
                className={`btn btn-sm ${section === t.id ? 'btn-outline' : 'btn-ghost-dark'}`}
                onClick={() => onChangeSection(t.id)}
              >
                {t.icon} {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {section === 'manual' && (
        <>
          <div className="card">
            <h3 className="card-title">화면별 기능 매뉴얼</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>메뉴</th>
                    <th>핵심 목적</th>
                    <th>주요 작업</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><strong>대시보드 · 리포트</strong></td>
                    <td>멀티 프레임워크 동시 준수율 및 추이 확인</td>
                    <td>카드 클릭으로 상세 드릴다운, PDF/Excel/CSV/MD/JSON 및 인증패키지·증적 ZIP 바인더 추출</td>
                  </tr>
                  <tr>
                    <td><strong>사내 정책 매핑 (AI)</strong></td>
                    <td>다중 사규 임포트 및 충돌·누락 분석</td>
                    <td><code>.docx/.md/.txt/.html</code> 업로드 → 충돌·구법령·모호 표현 진단 → <code>internal-policy</code> 팩 등록</td>
                  </tr>
                  <tr>
                    <td><strong>아키텍처 취합</strong></td>
                    <td>도메인팀 서비스 구성·개인정보 흐름 수집</td>
                    <td>정형 요청 발행 → <code>DOMAIN_OWNER</code> 제출 → 보안팀 승인 시 인벤토리 자동 반영</td>
                  </tr>
                  <tr>
                    <td><strong>개선 과제 · 알림</strong></td>
                    <td>미충족·만료임박 통제항목 후속 조치</td>
                    <td>자동 생성/해소 추적, 멀티 인증 영향도 배지, Slack/Webhook 알림 및 정기 리포트 발송</td>
                  </tr>
                  <tr>
                    <td><strong>정형 현황 입력</strong></td>
                    <td>자동 수집 외 항목의 결정론적 입력</td>
                    <td>JSON Schema 기반 팩트 입력, 자동 수집값 덮어쓰기 시 사유 코드 필수, 증적 파일 암호화 업로드</td>
                  </tr>
                  <tr>
                    <td><strong>데이터 인벤토리</strong></td>
                    <td>자산 대장 · 태그 · 스코프 · 수집기 설정</td>
                    <td>관리 상태(<code>MANAGED</code> 등)와 인증별 스코프 분리, 커스텀 필드 사전, AES-256-GCM 암호화 수집기 설정</td>
                  </tr>
                  <tr>
                    <td><strong>에이전트 (gRPC)</strong></td>
                    <td>분산 수집기 연결 상태 및 집계 확인</td>
                    <td>AWS · Linux · PostgreSQL · Okta/Entra ID · DataHub · Webhook 에이전트 Heartbeat 및 보수적 집계(Worst-Case)</td>
                  </tr>
                  <tr>
                    <td><strong>법령 · 규칙</strong></td>
                    <td>법령 개정 감지 및 규칙 승인(HITL)</td>
                    <td><code>laws/*.md</code> / Open API 스냅샷 Diff → 규칙 초안 → Dry-Run → 관리자 승인</td>
                  </tr>
                  <tr>
                    <td><strong>감사 로그</strong></td>
                    <td>위변조 방지 행위 이력 추적</td>
                    <td>모든 변경·인증 실패·다운로드 기록, <code>audit.jsonl</code> 해시 체인 무결성 검증</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <h3 className="card-title">역할 기반 권한 (RBAC) & 판정 상태</h3>
            <div className="diff-grid">
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>역할</th>
                      <th>권한 범위</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td><code>SYSTEM_ADMIN</code></td>
                      <td>전체 권한 (스케줄러, LLM 설정, 데이터 초기화 포함)</td>
                    </tr>
                    <tr>
                      <td><code>COMPLIANCE_ADMIN</code></td>
                      <td>규칙 승인, 증적 검토, 태그 사전, 스코프 승인, 수집기 설정</td>
                    </tr>
                    <tr>
                      <td><code>DOMAIN_OWNER</code></td>
                      <td>정형 현황 입력, 증적 업로드, 아키텍처 제출, 자산 태그 입력</td>
                    </tr>
                    <tr>
                      <td><code>AUDITOR</code></td>
                      <td>읽기 전용 (대시보드, 리포트 다운로드, 감사 로그 조회)</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>상태</th>
                      <th>의미</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td><span className="badge badge-pass">PASS</span></td>
                      <td>규칙 조건 충족 및 신선한 근거 확보</td>
                    </tr>
                    <tr>
                      <td><span className="badge badge-warn">WARN</span></td>
                      <td>충족 중이나 만료 임박 등 주의 필요 (준수율 1.0)</td>
                    </tr>
                    <tr>
                      <td><span className="badge badge-partial">PARTIAL</span></td>
                      <td>일부 조건만 충족 (준수율 0.0, 개선 과제 생성)</td>
                    </tr>
                    <tr>
                      <td><span className="badge badge-fail">FAIL</span></td>
                      <td>기준 미충족 (즉시 개선 과제 생성)</td>
                    </tr>
                    <tr>
                      <td><span className="badge badge-unknown">UNKNOWN</span></td>
                      <td>팩트 누락 또는 유효기간 만료(Stale) — 거짓 충족 방지</td>
                    </tr>
                    <tr>
                      <td><span className="badge badge-na">N/A</span></td>
                      <td>해당 기업/환경에 적용 제외 (분모 제외)</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      )}

      {section === 'process' && (
        <>
          <div className="card">
            <h3 className="card-title">표준 운영 프로세스 (도입 → 심사 → 상시)</h3>
            <div className="guide-steps">
              <div className="guide-step-card">
                <div className="guide-step-num">STEP 01</div>
                <h4>자산 식별 · 스코프</h4>
                <p className="text-sm text-muted">
                  인벤토리에 계정·서비스·DB·호스트를 등록(또는 외부 API 연동)하고, <code>env/owner/service</code> 태그와 인증별{' '}
                  <code>IN_SCOPE / OUT_OF_SCOPE</code>(제외 사유 포함)를 확정합니다.
                </p>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('inventory')}>
                  인벤토리 이동 <ArrowRight size={12} />
                </button>
              </div>

              <div className="guide-step-card">
                <div className="guide-step-num">STEP 02</div>
                <h4>수집 · 증적 확보</h4>
                <p className="text-sm text-muted">
                  gRPC 에이전트·DataHub·Webhook으로 기술 팩트를 자동 수집하고, 관리적 항목은 도메인팀이 정형 입력과 암호화 증적으로 제출합니다.
                </p>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('posture')}>
                  현황 입력 이동 <ArrowRight size={12} />
                </button>
              </div>

              <div className="guide-step-card">
                <div className="guide-step-num">STEP 03</div>
                <h4>자동 평가 · 갭 분석</h4>
                <p className="text-sm text-muted">
                  결정론적 엔진이 6대 인증과 사내 사규를 동시 평가합니다. 근거가 없는 항목은 <code>UNKNOWN</code>으로 분리되고 미충족 항목은 개선 과제로
                  자동 생성됩니다.
                </p>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('dashboard')}>
                  대시보드 이동 <ArrowRight size={12} />
                </button>
              </div>

              <div className="guide-step-card">
                <div className="guide-step-num">STEP 04</div>
                <h4>개선 · 심사 제출</h4>
                <p className="text-sm text-muted">
                  Slack 알림으로 과제를 해소하고, 심사 시점에 인증패키지(Excel)와 통제코드별 증적 바인더(ZIP · SHA-256 매니페스트)를 원클릭 추출합니다.
                </p>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('actions')}>
                  개선 과제 이동 <ArrowRight size={12} />
                </button>
              </div>
            </div>
          </div>

          <div className="card">
            <h3 className="card-title">권장 정기 운영 루틴</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>주기</th>
                    <th>담당</th>
                    <th>점검 항목</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><strong>일간 (자동)</strong></td>
                    <td>엔진 · 에이전트</td>
                    <td>상시 분석 실행, 에이전트 Heartbeat(OFFLINE) 점검, 외부 API 자산 동기화, 법령 개정 감지</td>
                  </tr>
                  <tr>
                    <td><strong>주간</strong></td>
                    <td>보안 · 개발팀</td>
                    <td>신규 <code>FAIL / WARN</code> 개선 과제 처리, <code>UNKNOWN</code> 누락 팩트 보완, 필수 태그 누락 자산 정리</td>
                  </tr>
                  <tr>
                    <td><strong>월간</strong></td>
                    <td>컴플라이언스팀</td>
                    <td>상시 점검 운영 리포트(30일) 검토, 만료 임박 증적 갱신, 미등록 외부 태그 승격 및 Drift 확인</td>
                  </tr>
                  <tr>
                    <td><strong>분기 / 반기</strong></td>
                    <td>전사 · 도메인팀</td>
                    <td>도메인팀 아키텍처·개인정보 흐름 취합, <code>OUT_OF_SCOPE</code> 제외 사유 재검토, 사규 충돌 분석</td>
                  </tr>
                  <tr>
                    <td><strong>심사 전</strong></td>
                    <td>보안팀 · 감사자</td>
                    <td>인증패키지 Excel + 증적 바인더 ZIP 추출, 감사 로그 해시 체인 검증(<code>/audit-logs/verify</code>)</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {section === 'usecases' && (
        <div className="card">
          <h3 className="card-title">실무 유즈케이스</h3>
          <div className="guide-usecase-grid">
            <div className="guide-usecase-card">
              <div className="flex-between">
                <span className="badge badge-pass">UC-01</span>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('dashboard')}>
                  열기 <ArrowRight size={12} />
                </button>
              </div>
              <h4>멀티 인증 동시 준비 (ISMS-P + ISO 27001 + PCI-DSS)</h4>
              <p className="text-sm text-muted">
                인증마다 엑셀을 따로 만들지 않고 한 번 수집한 팩트를 6대 프레임워크에 동시 투영합니다. PCI-DSS(비밀번호 12자·취약점 90일) 등 강화 임계치는
                <code>conditions.json</code>으로 자동 분리 평가됩니다.
              </p>
            </div>

            <div className="guide-usecase-card">
              <div className="flex-between">
                <span className="badge badge-warn">UC-02</span>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('inventory')}>
                  열기 <ArrowRight size={12} />
                </button>
              </div>
              <h4>인증 범위 밖 내부 자산 관리 & 제외 증적</h4>
              <p className="text-sm text-muted">
                사내 개발·테스트 서버를 대장에서 숨기지 않고 <code>MANAGED</code>로 두되, <code>isms-p</code>만 <code>OUT_OF_SCOPE</code>(사유:
                실데이터 미보관·망분리, 재검토일 지정)로 기록하고 <code>internal-policy</code>는 <code>IN_SCOPE</code>로 유지합니다.
              </p>
            </div>

            <div className="guide-usecase-card">
              <div className="flex-between">
                <span className="badge badge-na">UC-03</span>
                <button className="btn btn-xs btn-outline" onClick={() => onChangeSection('api')}>
                  API 보기 <ArrowRight size={12} />
                </button>
              </div>
              <h4>CI/CD · Terraform으로 자산 자동 등록·삭제</h4>
              <p className="text-sm text-muted">
                인벤토리 → <strong>수집기 연결 설정 (암호화)</strong>에서 <code>WEBHOOK_INGEST</code> 시크릿을 발급하고, 배포 파이프라인에서{' '}
                <code>/api/v1/external/assets</code>로 멱등 Upsert·배치·소프트 삭제(<code>?mode=soft</code>)를 호출합니다.
              </p>
            </div>

            <div className="guide-usecase-card">
              <div className="flex-between">
                <span className="badge badge-unknown">UC-04</span>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('policy')}>
                  열기 <ArrowRight size={12} />
                </button>
              </div>
              <h4>다중 사규 충돌 진단 및 법령 개정 대응</h4>
              <p className="text-sm text-muted">
                여러 권의 사규를 올려 수치 충돌(예: 8자 vs 12자)과 법령 미달·구법령 인용을 찾고, 통합 기준선 팩으로 등록합니다. 법령 개정 시에는 Diff와
                Dry-Run을 거친 뒤 관리자 승인(HITL)으로 반영합니다.
              </p>
            </div>

            <div className="guide-usecase-card">
              <div className="flex-between">
                <span className="badge badge-fail">UC-05</span>
                <button className="btn btn-xs btn-outline" onClick={() => onNavigateTab('architecture')}>
                  열기 <ArrowRight size={12} />
                </button>
              </div>
              <h4>도메인팀 아키텍처 · 개인정보 흐름 취합</h4>
              <p className="text-sm text-muted">
                자동 수집기가 알 수 없는 개인정보 처리 목적·법적 근거·외부 수탁사·국외이전 정보를 도메인팀에 정형 요청합니다. 승인하면 구성 요소가 데이터
                인벤토리에 자동 반영되고 전사 흐름도 보고서가 생성됩니다.
              </p>
            </div>
          </div>
        </div>
      )}

      {section === 'api' && (
        <>
          <div className="card">
            <h3 className="card-title">외부 자산 API (`/api/v1/external/assets`)</h3>
            <p className="text-sm text-muted">
              먼저 <strong>데이터 인벤토리 → 수집기 연결 설정 (암호화)</strong>에서 <code>WEBHOOK_INGEST</code>를 추가하고 <code>sharedSecret</code>(선택:{' '}
              <code>allowedIpCidr</code>)을 저장하세요. 이 토큰은 오직 외부 자산 API에만 유효하며 다른 관리자 API에는 접근할 수 없습니다.
            </p>
            <pre
              style={{
                background: '#0a0a0a',
                color: '#e5e5e5',
                padding: 16,
                borderRadius: 10,
                overflowX: 'auto',
                fontSize: 12.5,
                lineHeight: 1.6,
              }}
            >
              <code>{`# 1. 단건 추가/수정 (canonicalKey 또는 name 기준 멱등 Upsert)
curl -X POST http://localhost:4000/api/v1/external/assets \\
  -H "Authorization: Bearer <SHARED_SECRET>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "name": "payment-rds-prod",
    "type": "DATABASE",
    "environment": "PROD",
    "owner": "결제플랫폼팀",
    "hasPersonalData": true,
    "canonicalKey": "arn:aws:rds:ap-northeast-2:123456789012:db:payment-prod",
    "parentKey": "prod-payment-aws",
    "observedTags": { "Environment": "prod", "eks:cluster-name": "prod-1" }
  }'

# 2. 단건 삭제 (ARN처럼 /가 많으면 쿼리 파라미터 권장, ?mode=soft 시 DECOMMISSIONED 전환)
curl -X DELETE "http://localhost:4000/api/v1/external/assets?canonicalKey=arn:aws:rds:ap-northeast-2:123456789012:db:payment-prod" \\
  -H "X-API-Key: <SHARED_SECRET>"

# 3. 배치 추가/수정/삭제 (최대 500건, 부분 성공)
curl -X POST http://localhost:4000/api/v1/external/assets/bulk \\
  -H "Authorization: Bearer <SHARED_SECRET>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "upsert": [{ "name": "cache-01", "type": "DATABASE", "environment": "PROD" }],
    "delete": [{ "name": "old-host", "mode": "soft" }]
  }'`}</code>
            </pre>
          </div>

          <div className="card">
            <h3 className="card-title">주요 내부 관리 REST API</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>엔드포인트</th>
                    <th>권한</th>
                    <th>설명</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><code>GET /api/v1/inventory?status=&amp;tag=&amp;include=effective</code></td>
                    <td>전체</td>
                    <td>자산 목록 + 상태·태그·스코프(<code>scope:isms-p=out</code>) 필터</td>
                  </tr>
                  <tr>
                    <td><code>GET/POST/PUT/DELETE /api/v1/tag-definitions</code></td>
                    <td><code>COMPLIANCE</code></td>
                    <td>구조화 태그 · 커스텀 필드 사전 관리</td>
                  </tr>
                  <tr>
                    <td><code>PUT /api/v1/inventory/:id/tags</code></td>
                    <td><code>WRITE_POSTURE</code></td>
                    <td>자산 태그 일괄 저장 (사전 타입·정규식 검증)</td>
                  </tr>
                  <tr>
                    <td><code>PUT /api/v1/inventory/:id/scopes/:frameworkId</code></td>
                    <td><code>COMPLIANCE</code></td>
                    <td>인증별 스코프(포함/간접/제외) 및 제외 사유·재검토일 승인</td>
                  </tr>
                  <tr>
                    <td><code>GET/POST/PUT/DELETE /api/v1/collector-configs</code></td>
                    <td><code>COMPLIANCE</code></td>
                    <td>수집기 연결 설정 (<code>AES-256-GCM</code> 암호화, 조회 시 마스킹)</td>
                  </tr>
                  <tr>
                    <td><code>GET /api/v1/frameworks/:id/binder.zip</code></td>
                    <td>전체</td>
                    <td>프레임워크별 통제코드 폴더링 증적 바인더 ZIP</td>
                  </tr>
                  <tr>
                    <td><code>GET /api/v1/certification/package</code></td>
                    <td>전체</td>
                    <td>심사 제출용 통합 패키지 (Excel / Markdown)</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
