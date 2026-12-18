# AuditPulse

**멀티 프레임워크 상시 컴플라이언스 자동 점검·리포팅 플랫폼**입니다.
국내 **ISMS-P(101개 공식 기준)**를 메인 프레임워크로 기본 탑재하되, 특정 인증에 종속되지 않고 **한 번 수집한 공통 팩트**를 **ISMS-P · ISO/IEC 27001 · SOC 2 · 사내 보안정책** 등 여러 기준에 동시 매핑해 진단·심사·상시 운영 리포트를 생성합니다.

> **처음 방문하셨나요?** 개발자와 인증 담당자가 매주 함께 보는 입문서 **[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)**와 **[주요 보안 인증 비교 가이드](docs/FRAMEWORKS-OVERVIEW.md)**부터 읽어보세요.

[![AuditPulse 사용 프로세스 워크스루 미리보기](docs/screenshots/walkthrough.gif)](docs/screenshots/process-walkthrough.mp4)

> **[고화질 사용 프로세스 동영상 보기 (MP4 · 1280×800 · ~27초)](docs/screenshots/process-walkthrough.mp4)** — **도입 → 심사 → 상시 운영** 4단계 순서(`OVERVIEW` → `STEP 01` 자산 식별·태그·스코프·암호화 수집기 설정 → `STEP 02` 에이전트·아키텍처·정형 입력·증적 → `STEP 03` 멀티 프레임워크 대시보드·드릴다운·사규 분석 → `STEP 04` 개선 과제·감사 로그·제출)
> *(GitHub README는 상대 경로 `.mp4` 인라인 재생을 지원하지 않아 미리보기 GIF를 함께 배치했습니다. 이미지를 클릭하거나 위 링크로 MP4를 바로 재생할 수 있습니다.)*

## 문서 안내

### 처음 시작하는 분 · 주간 운영 (학습 & 가이드)

| 문서 | 대상 / 목적 |
| --- | --- |
| [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md) | **개발자 · 인증 담당자 입문 가이드** — 원리, 역할별 1주차 학습 로드맵, 주간 점검 루틴, 용어 사전 |
| [docs/MENU-GUIDE.md](docs/MENU-GUIDE.md) | **메뉴별 화면 설명** — 사이드바 메뉴 순서대로 스크린샷과 기능·사용법 정리 (증적 등록, 자료 요청·독촉, 태그·스코프, PDF 분석 코멘트 포함) |
| [docs/SCALE-GROUPING-DESIGN.md](docs/SCALE-GROUPING-DESIGN.md) | **대규모 환경 설계안(제안)** — 계정 수십 · DB 수천 대를 허브·직접 수집 혼용 + 태그 그룹 집계 + Top N 화면으로 다루는 방법과 단계별 계획 |
| [docs/FRAMEWORKS-OVERVIEW.md](docs/FRAMEWORKS-OVERVIEW.md) | **주요 보안 인증 한눈에 비교** — ISMS-P · ISO 27001 · SOC 2 · CSAP · 사내 정책 차이 및 우선순위 |
| [frameworks/README.md](frameworks/README.md) | **프레임워크 팩 가이드** — `frameworks/*/` 구조 및 새 인증·사내 내규 팩 추가 방법 |

### 인증별 기본 지식 & 프레임워크 팩 (`frameworks/`)

| 프레임워크 | 팩 위치 | 기초 지식 가이드 | 통제 기준 · 매핑 |
| --- | --- | --- | --- |
| **ISMS-P** *(메인 · 기본 내장)* | [frameworks/isms-p/](frameworks/isms-p/) | [ISMS-P 기초 가이드](frameworks/isms-p/docs/GUIDE.md) · [21개 카테고리별 기본 지식](frameworks/isms-p/docs/CATEGORIES.md) | [공식 101개 기준](frameworks/isms-p/controls.csv) (100% 매핑) |
| **ISO/IEC 27001:2022** | [frameworks/iso27001/](frameworks/iso27001/) | [ISO 27001 기초 가이드](frameworks/iso27001/docs/GUIDE.md) | [Annex A 핵심 25개](frameworks/iso27001/controls.csv) · [Crosswalk](frameworks/iso27001/crosswalk.json) |
| **SOC 2 Type II** | [frameworks/soc2/](frameworks/soc2/) | [SOC 2 기초 가이드](frameworks/soc2/docs/GUIDE.md) | [TSC 핵심 18개](frameworks/soc2/controls.csv) · [Crosswalk](frameworks/soc2/crosswalk.json) |
| **CSAP** *(공공 클라우드)* | [frameworks/csap/](frameworks/csap/) | [CSAP 기초 가이드](frameworks/csap/docs/GUIDE.md) | [관리·기술·공공 18개](frameworks/csap/controls.csv) · [Crosswalk](frameworks/csap/crosswalk.json) |
| **금융권 전자금융감독규정** | [frameworks/efsr/](frameworks/efsr/) | [전자금융규정 기초 가이드](frameworks/efsr/docs/GUIDE.md) | [핵심 의무 20개](frameworks/efsr/controls.csv) · [Crosswalk](frameworks/efsr/crosswalk.json) · [강화 조건](frameworks/efsr/conditions.json) |
| **PCI-DSS v4.0** *(카드 결제)* | [frameworks/pci-dss/](frameworks/pci-dss/) | [PCI-DSS 기초 가이드](frameworks/pci-dss/docs/GUIDE.md) | [12대 요구사항](frameworks/pci-dss/controls.csv) · [Crosswalk](frameworks/pci-dss/crosswalk.json) · [강화 조건](frameworks/pci-dss/conditions.json) |

### 플랫폼 설계 · 연동 · 운영 문서

| 문서 | 대상 / 목적 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 내부 데이터 흐름, 리포트 카탈로그, 모듈 구성, SI 커스터마이징 가이드 |
| [docs/ISMSP-IMPACT-ASSESSMENT.md](docs/ISMSP-IMPACT-ASSESSMENT.md) | **ISMS-P · 멀티 인증 업무 개선 효과 분석 (Rev 3.0)** — 자동화 실측, 교차 재사용률, 과적합 점검 및 범용 고도화 방향 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | SRS 대비 구현 현황(Traceability Matrix), 통제 커버리지, 추가 구현 백로그 |
| [docs/SRS.md](docs/SRS.md) | 소프트웨어 요구사항 명세서 (초기 v0.2 설계 기준선) |
| [docs/CASE-STUDY.md](docs/CASE-STUDY.md) | 설계 원칙, 컨설팅·도입·인계 절차, 운영 체크리스트 |
| [queries/README.md](queries/README.md) | Snowflake · Splunk · 범용 HTTP JSON 선언형 YAML 쿼리 팩 작성 가이드 |
| [laws/README.md](laws/README.md) | 로컬 수집 국내 법령·고시 저장소(`laws/*.md`) 안내 |
| [.env.example](.env.example) | 서버·에이전트·DataHub·알림·암호화 전체 환경변수 템플릿 |

---

## 주요 기능

- **결정론적 상시 자동 분석**: 3값 논리(`PASS / WARN / PARTIAL / FAIL / N/A / UNKNOWN`) 규칙 엔진, 현황 변경 즉시 재평가 + 설정 주기 자동 평가, 출처 우선순위(자동값 > 수동값) 및 신선도 검증
- **플러그인형 멀티 프레임워크 (Collect Once, Comply Many)**: [frameworks/isms-p/controls.csv](frameworks/isms-p/controls.csv) ISMS-P 101개 공식 기준(105개 규칙, 100% 매핑)을 메인으로 기본 내장하고, **ISO/IEC 27001:2022 · SOC 2 Type II · CSAP · 금융권 전자금융감독규정 · PCI-DSS v4.0** 5종 팩(`GET /api/v1/frameworks`)으로 6대 인증·규제를 동시 평가.
  - **프레임워크별 강화 임계치(`conditions.json`) 분리**: PCI-DSS(비밀번호 ≥ 12자·취약점 ≤ 90일), 전자금융규정(로그 ≥ 1,825일·취약점 ≤ 180일) 등 ISMS-P와 다른 기준을 개별 평가해 거짓 충족 방지
  - **통합 최강 기준선(`GET /api/v1/frameworks/baseline`) & 상세 드릴다운**: 선택한 인증 조합을 한 번에 통과하기 위한 팩트별 최강 기준 자동 합성, 대시보드 카드 클릭으로 통제별 상세 판정표 조회
  - **개선과제 멀티 인증 동시 영향도**: `action_items`에 동시 영향을 받는 모든 인증·통제코드 배지 표시 및 고영향 항목 우선 정렬
- **다중 사규 임포트 · 충돌/부족 LLM 심층 분석**: 여러 권의 사규(`.docx · .md · .txt · .html` 일괄 업로드 또는 텍스트 입력)를 임포트하면, **Claude LLM**이 사규 간 책임·절차·예외 충돌, 추상적·모호한 표현(&ldquo;적절한 조치&rdquo; 등), 법령·인증 대비 누락 사항을 의미 단위로 분석해 구체적 개정 문구를 제안(전송 전 이메일·전화번호·내부 IP 자동 마스킹). 정형 수치 충돌·법령 미달·구법령 인용 탐지 및 `frameworks/internal-policy/` 통합 기준선 팩 원클릭 등록 지원
- **도메인팀 아키텍처 · 개인정보 흐름 요청 및 전사 취합**: 에이전트가 추론할 수 없는 서비스 인증 범위·개인정보 처리 목적·법적 근거·외부 수탁사·국외이전·CIA 등급을 도메인팀에 정형 요청 → 도메인팀(`DOMAIN_OWNER`) 제출 → 보안팀 승인(인벤토리 자동 반영) → 전사 통합 대장·리스크 알림·Mermaid 아키텍처/데이터 흐름도·Markdown 보고서 자동 생성
- **시계열 다중 증적 저장소 & 범용 증적 바인더 ZIP**: 항목별 기간(`periodLabel`) 다중 증적을 덮어쓰지 않고 누적 보관하며 2단계 검토(승인/반려)와 **AES-256-GCM** 암호화·SHA-256 무결성 검증을 적용. 모든 프레임워크 공용으로 통제코드별 폴더링된 복호화 증적 + 색인 리포트 + SHA-256 매니페스트 **ZIP 바인더**(`GET /api/v1/frameworks/:id/binder.zip`) 원클릭 추출
- **3단계 유연한 자동 수집 아키텍처**: [proto/auditpulse_agent.proto](proto/auditpulse_agent.proto) 기반 gRPC Agent Manager(`50051`) + 보수적 집계(Worst-Case Aggregation)
  1. **직접 수집 에이전트**: Cloud(AWS), Host(Linux), DB·IdP(PostgreSQL·Okta·Entra ID·팩트 파일)
  2. **DataHub 통합 수집기**: Splunk · Snowflake · 범용 HTTP JSON에서 선언형 YAML 쿼리 팩으로 집계 결과만 수집
  3. **초경량 로그 수신기(Webhook)**: SIEM/Data Lake 없이 EDR·MDM·VPN·패치·SCM 이벤트를 `POST /events`로 수신해 요약 보고
- **법령 파이프라인 & HITL 승인**: `laws/*.md` 및 국가법령정보센터 Open API(`LAW_API_OC`) 조문 수집 → 스냅샷·조문 Diff → 영향 규칙 식별 → AI 초안(선택) → Dry-Run → 관리자 승인
- **보안 · 감사 · 알림**: 역할 기반 인증(RBAC), 감사 로그 SQLite + 해시체인 JSONL 내보내기 및 변조 검증, DB 내 Webhook URL AES-256-GCM 암호화 저장 및 SSRF 차단, 운영 환경 Mock 커넥터 차단, Slack/Webhook 실시간 알림
- **멀티포맷 리포트 & 출처 요약**: 진단 리포트(PDF·Excel·CSV·JSON·MD), 심사 제출 패키지(3시트 Excel·MD), 프레임워크별 증적 바인더(ZIP), **상시 점검 운영 리포트**(기간 추이·상태 이탈 Drift·개선과제 지연·증적 만료 캘린더·에이전트 가동성, 4시트 Excel·MD·JSON), 전사 아키텍처·다중 사규 통합 분석 보고서, 법령 점검 체크리스트 — 모든 리포트에 평가 입력·결과 해시 및 기준 버전 출처 포함

---

## 화면

가상 데모 데이터(`아크메 핀테크 (Demo)`) 기준 주요 화면입니다(실제 회사 데이터 아님). 메뉴별 전체 화면과 사용법은 **[docs/MENU-GUIDE.md](docs/MENU-GUIDE.md)**에서 확인할 수 있습니다.

### 멀티 프레임워크 대시보드 · 인증별 상세 드릴다운

한 번 수집한 공통 팩트로 **ISMS-P · ISO 27001 · SOC 2 · CSAP · 전자금융규정 · PCI-DSS · 사내 사규**를 동시 판정하고, 각 카드에서 상세 판정표와 통제코드별 **증적 ZIP 바인더**를 바로 확인할 수 있습니다.

| 멀티 프레임워크 대시보드 · 리포트 | 인증별 강화 기준 상세 드릴다운 (PCI-DSS) |
| --- | --- |
| ![대시보드](docs/screenshots/dashboard.png) | ![인증 상세 드릴다운](docs/screenshots/dashboard-drilldown.png) |

### 다중 사규 충돌·부족 분석 (Claude LLM) · 도메인팀 아키텍처 취합

여러 권의 사규(`.docx · .md · .txt · .html`)를 임포트해 충돌·미달·구법령·모호 표현을 진단하고, 도메인팀에 서비스 아키텍처·개인정보 흐름·외부 수탁사를 정형 요청해 전사 통합 리스크를 취합합니다.

| 다중 사규 임포트 · 충돌/부족 분석 (AI) | 도메인팀 아키텍처 · 개인정보 흐름 취합 |
| --- | --- |
| ![다중 사규 분석](docs/screenshots/policy.png) | ![아키텍처 취합](docs/screenshots/architecture.png) |

### 개선 과제(멀티 인증 동시 영향도) · 정형 현황 입력

미충족·만료임박 항목마다 동시 영향을 받는 모든 인증 배지(예: `7개 인증 동시 영향`)와 보완 가이드를 표시하고, JSON Schema 기반 정형 입력과 AES-256-GCM 암호화 시계열 증적을 관리합니다.

| 개선 과제 · 외부 알림 | 정형 현황 입력 · 자동 수집 |
| --- | --- |
| ![개선 과제](docs/screenshots/actions.png) | ![정형 현황 입력](docs/screenshots/posture.png) |

### 인벤토리 · 분산 에이전트 · 법령·규칙 · 감사 로그

| 데이터 인벤토리 · 연동 추천 | 분산 에이전트 (gRPC · 보수적 집계) |
| --- | --- |
| ![데이터 인벤토리](docs/screenshots/inventory.png) | ![에이전트](docs/screenshots/agents.png) |

| 법령 저장소 · 규칙 승인 (HITL) | 위변조 방지 감사 로그 · 해시체인 검증 |
| --- | --- |
| ![법령·규칙](docs/screenshots/laws.png) | ![감사 로그](docs/screenshots/audit.png) |

---

## 빠른 시작

```bash
# 1. 의존성 설치
npm install

# 2. 빌드 및 서버 실행 (HTTP http://localhost:4000 + gRPC 0.0.0.0:50051 동시 기동)
npm run build
npm start

# (선택) 가상 데모 데이터셋 적재 (아크메 핀테크 Demo: 증적·에이전트·사규·아키텍처 일괄 시드)
# 웹 UI 우측 상단 [데이터 초기화] 모달에서도 원클릭으로 데모 적재 및 전체 데이터 삭제(초기화) 가능
npm run seed:demo

# 3. (별도 터미널) 수집 에이전트 실행 — 회사 환경에 맞게 선택
npm run agents:once                                                             # 시연용 데모 1회 수집
npm run agents:demo                                                             # 시연용 데모 상시 연결
npm run agents                                                                  # 실수집 (AWS / Linux Host / DB·IdP)
AGENT_DATAHUB_QUERY_PACK=queries/snowflake.example.yaml npm run agents:datahub:validate # DataHub YAML 사전 검증
AGENT_DATAHUB_QUERY_PACK=queries/snowflake.example.yaml npm run agents:datahub  # DataHub 상시 수집
npm run agents:receiver                                                         # 초경량 Webhook 수신기 (기본 127.0.0.1:5055)
```

개발 모드(API `4000` + Vite `5173` 핫 리로드) 및 테스트:

```bash
npm run dev
npm test
```

---

## 수집 에이전트 선택 가이드

모든 수집기는 **판단할 수 없는 항목을 추측해 보고하지 않습니다**(서버에서 `UNKNOWN` 처리). 수집기별 상태(`OK / WARNING / ERROR`)는 Heartbeat로 전달되어 대시보드에서 확인할 수 있으며, 개인정보 원문과 비밀값은 수집하지 않습니다.

| 수집 방식 | 에이전트 | 수집 대상 | 적합한 환경 / 비고 |
| --- | --- | --- | --- |
| **직접 수집** | Cloud (AWS) | IAM 비밀번호·MFA·미사용 자격증명·액세스 키, S3 퍼블릭 차단, CloudTrail 보관, ELB TLS, 보안그룹 개방, EBS/RDS 암호화, KMS 교체, GuardDuty | 읽기 전용 AWS 권한(`AWS_REGION`). 다중 리전은 리전별 실행 시 서버가 최악값 집계 |
| **직접 수집** | Host (Linux) | pwquality, nginx/Apache TLS, ClamAV(`AGENT_ANTIMALWARE_CHECK_CMD`), SSH root 로그인, NTP, 방화벽(firewalld/ufw), 취약점·백업 복구 리포트 경과일 | 대상 Linux 서버 직접 설치. 점검 결과 파일 경로(`AGENT_VULN_SCAN_REPORT_PATH`, `AGENT_BACKUP_RESTORE_REPORT_PATH`) 지원 |
| **직접 수집** | DB · IdP | PostgreSQL TLS·접속기록 보관일(`AGENT_PG_DSN`), Okta 비밀번호·MFA·미사용 계정, Entra ID MFA, 운영자 점검 JSON 팩트 파일(`AGENT_*_FACTS_PATH`) | 메타데이터만 읽기 전용 조회. 팩트 파일은 `AGENT_FACTS_MAX_AGE_HOURS`(기본 48h) 초과 시 `UNKNOWN` |
| **중앙 허브** | DataHub (Splunk · Snowflake · HTTP JSON) | 사내 보안 데이터 레이크·SIEM에 적재된 모든 ISMS-P 팩트 | **SIEM/Data Lake 보유 시 권장.** 코드 수정 없이 선언형 YAML([queries/README.md](queries/README.md))로 회사별 테이블·인덱스·코드값 매핑. Read-Only·1행 집계·`observed_at` 신선도 가드 내장 |
| **초경량 푸시** | Log Receiver (Webhook) | EDR(`antimalware_auto_update`), MDM(`endpoint_encryption_and_mdm_enforced`), VPN MFA, 패치 SLA, SCM 시크릿 스캔 | **SIEM/Data Lake가 없을 때.** `POST /events`로 보안 제품 JSON을 받아 원문은 버리고 단말 해시별 요약만 gRPC 보고 |

> **참고**: AWS CloudTrail 보관기간은 관리 이벤트 기준이므로, 애플리케이션 개인정보 접속기록 보관기간은 DB 실수집기·DataHub·팩트 파일 등 별도 수집원을 연동해야 합니다.

---

## 핵심 운영 기능 요약

- **법령 파이프라인**: `laws/*.md`(또는 `LAW_API_OC` Open API) → 조문 파싱 → 버전 스냅샷 → 조문 Diff → 영향 규칙 식별 → 규칙 초안(`PENDING`). 평가 조건을 자동 도출하지 못한 초안은 `PATCH /api/v1/laws/proposals/:id`로 편집·검증 후에만 승인 가능합니다.
- **법령 점검 템플릿 (공용) & 체크리스트**: `templates/<lawId>.draft|approved.json`은 회사 무관 공통 체크포인트를 관리하며, `GET /api/v1/checklist`는 승인본에 규칙 엔진 판정을 채워 LLM 호출 없이 생성합니다.
- **법령·현황 대조 분석 (Claude API, 선택)**: `ANTHROPIC_API_KEY`는 `.env`로만 받으며 UI/API에 노출되지 않습니다. `GET/PUT /api/v1/settings/llm`에서 `allowCompanyData`를 켠 경우에만 익명 설정값·판정 결과를 전송하며(회사명·증적·PII 제외), 최종 판정은 항상 규칙 엔진입니다.
- **감사 로그 해시체인 & 출처 요약**: 감사 로그는 SQLite와 `<data>/logs/audit.jsonl`(`AUDIT_LOG_EXPORT=file`)에 해시체인으로 기록되며 `GET /api/v1/audit-logs/verify`(UI 검증 버튼 포함)로 위변조를 탐지합니다. 401/403 인증·권한 실패도 감사 로그에 기록됩니다.
- **다중 사규 임포트 · LLM 심층 분석**: `POST /api/v1/policy-mapper/documents/import`로 `.docx/.md/.txt/.html` 사규를 일괄 임포트하고, `POST /api/v1/policy-mapper/portfolio/llm-review`로 사규 간 의미 충돌·모호 표현·누락 조항을 Claude LLM으로 검토합니다(`allowCompanyData` 활성화 필요, 전송 전 민감정보 마스킹).
- **도메인팀 아키텍처 취합**: `POST /api/v1/architecture/requests`로 도메인팀에 요청을 발행하고, `DOMAIN_OWNER`가 `/submit`으로 제출한 서비스 구성·개인정보 흐름·수탁사 현황을 보안팀이 `/review`로 승인해 전사 Mermaid 흐름도 및 보고서(`/api/v1/architecture/report`)로 취합합니다.
- **시계열 증적 & 프레임워크 바인더 ZIP**: `GET /api/v1/evidences`로 기간별 누적 증적 이력과 2단계 승인(`/review`)을 관리하며, `GET /api/v1/frameworks/:id/binder.zip`으로 모든 내장 프레임워크별 통제 폴더링 증적 ZIP을 추출합니다.
- **데이터 인벤토리 & 연동 추천**: 운영 시스템을 등록하면 `GET /api/v1/inventory/recommendations`가 `UNKNOWN` 규칙 해소를 위한 수집기 연동 우선순위와 실행 명령을 추천합니다.
- **통제항목 커버리지 & 개선 과제**: `GET /api/v1/coverage`가 `frameworks/isms-p/controls.csv` 101개 기준 대비 규칙 연결률을 보고하며, `GET /api/v1/frameworks` 및 `GET /api/v1/frameworks/baseline`으로 모든 내장 프레임워크 준수 현황과 통합 최강 기준선을 조회합니다. `action_items`(`/api/v1/actions`)가 미충족·만료 임박 항목의 담당자·기한·멀티 인증 동시 영향도·해소를 자동 추적합니다.

---

## 주요 환경변수

전체 목록과 예시 값은 [.env.example](.env.example)을 참고하세요.

| 분류 | 환경변수 | 설명 |
| --- | --- | --- |
| **서버 · 인증** | `PORT`, `AUDITPULSE_API_TOKENS`, `CORS_ORIGINS` | HTTP 포트(기본 `4000`), RBAC 토큰(`이름:ROLE:토큰`, 운영 필수), 허용 출처 |
| **gRPC · 에이전트** | `AGENT_ENROLLMENT_TOKEN`, `AGENT_EVAL_DEBOUNCE_SECONDS`, `AGENT_AWS_ACCOUNTS(_FILE)`, `AGENT_AWS_ASSUME_ROLE_NAME`, `AGENT_COLLECT_JITTER_PERCENT`, `GRPC_TLS_CERT/KEY/CA`, `AGENT_TLS_*` | 에이전트 등록 토큰(운영 시 기본값 금지), 보고 일괄 평가 창(초, 0=즉시), gRPC TLS/mTLS |
| **평가 · 감사 · 암호화** | `CONTINUOUS_INTERVAL_SECONDS`, `AUDIT_LOG_EXPORT`, `EVIDENCE_ENCRYPTION_KEY` | 상시 평가 주기(기본 `300`초), 감사 로그 JSONL 내보내기, 증적·Webhook URL AES-256-GCM 키 |
| **법령 · AI (선택)** | `LAW_API_OC`, `LAW_SYNC_INTERVAL_HOURS`, `ANTHROPIC_API_KEY`, `LAW_LLM_MODEL` | 국가법령정보센터 Open API 키, 법령 동기화 주기(기본 `24`h), Claude API 키 및 모델 |
| **알림 (선택)** | `ALERT_WEBHOOK_URL`, `ALERT_CHANNEL_TYPE`, `ALLOW_PRIVATE_WEBHOOK_URL` | Slack/Generic Webhook 실시간 알림(SSRF 기본 차단, 사내 릴레이 허용 시 `ALLOW_PRIVATE_WEBHOOK_URL=true`) |
| **DataHub / 수신기** | `AGENT_DATAHUB_QUERY_PACK`, `SNOWFLAKE_*`, `SPLUNK_*`, `DATAHUB_HTTP_*`, `AGENT_RECEIVER_*` | 선언형 YAML 쿼리 팩 경로, DataHub 인증 정보, 초경량 Webhook 수신 포트·토큰 |
