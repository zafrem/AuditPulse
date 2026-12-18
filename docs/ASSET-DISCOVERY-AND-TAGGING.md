# 비식별 자산 탐색 · 구조화 태그 · 커스텀 필드 설계 초안

> **상태**: Phase 1 + 암호화 수집기 설정 구현 완료 (Phase 2~4 대기)
> **목적**: AuditPulse의 경량 구조(`Express + SQLite + gRPC`)를 유지하면서, 외부 수집·집계 소스로 비식별(미등록) 자산을 탐색·대사(Diff)하고, **관리 상태**와 **프레임워크별 심사 범위**를 분리 관리한다.

---

## 1. 핵심 설계 원칙

1. **수집·집계는 바깥에서, AuditPulse는 대사(Diff)만 수행**
   - 원본 로그(VPC Flow Logs, DNS 원문, CUR 수천만 행)나 소스코드 전체는 `SQLite`에 저장하지 않는다.
   - 기존 `agents` / `DataHub`(Snowflake·Splunk·HTTP JSON YAML 집계 쿼리) / `logReceiver`(Webhook) / `factsFile` 경로를 통해 **요약 스냅샷(수백~수천 행)**만 일 1회~주 1회 수신한다.
   - 모든 탐색 소스는 **선택 연결(Opt-in)**이며, 연결된 소스끼리만 교차 검증한다.

2. **2축 분리: "관리 상태" ≠ "인증 심사 범위"**
   - 특정 인증(예: ISMS-P, PCI-DSS)의 심사 대상이 아니더라도 **내부 관리 대상(`MANAGED`)**으로 둘 수 있어야 한다.
   - Diff는 특정 인증 범위가 아니라 **전체 관리 대장(`MANAGED` 포함)**과 비교한다.
   - 제외(`OUT_OF_SCOPE`)된 자산은 삭제·숨김 처리하지 않고 **제외 사유·승인자·재검토일**을 보관해 심사 증적으로 활용한다.

3. **구조화 태그 + 커스텀 필드 (단일 사전 기반)**
   - 자유 문자열 태그의 오타·표기 혼재(`prod` vs `PROD` vs `운영`)를 막기 위해 **태그/커스텀 필드 사전(`tag_definitions`)**으로 타입과 허용값을 검증한다.
   - 동시에 회사가 필요한 항목(예: 비용 센터, CIA 등급, 유지보수 만료일, 망 구분 등)을 **커스텀 필드로 자유롭게 추가**할 수 있다.
   - 단, 심사 증적성 메타데이터(제외 사유·승인자·재검토일)는 태그에 넣지 않고 별도 테이블(`asset_scope_decisions`)로 분리한다.

4. **출처 우선순위 & 상속(Inheritance)**
   - 기존 `mergeFacts` 철학과 동일하게 태그에도 출처(`observed` / `inferred` / `managed`)를 둔다.
   - `env`·`cost_center` 같은 일반 필드는 외부 태그를 수용하고, `data`·`lifecycle` 같은 보안 핵심 필드는 **`managed`(보안팀 확정)가 우선**하며 외부 태그와 다르면 Drift 경고를 띄운다.
   - `AWS Account / Project → Service → 개별 자산(DB, Host, Network Device 등)` 순서로 태그를 기본 상속하고, 예외인 하위 자산만 덮어쓴다(Override).

---

## 2. 비식별 자산 탐색 소스 & 도입 단계

| 단계 | 소스 | 수집 경로 | 주요 조인 키 | 보완하는 사각지대 |
| :--- | :--- | :--- | :--- | :--- |
| **1차 코어** | **1. 클라우드 관리 API** | 기존 `agents` (AWS 등) | `ARN`, `Resource ID`, `Account ID` | 전체 인프라 기준선(Baseline) |
| **1차 코어** | **2. 청구서 (CUR / Cost)** | `DataHub` YAML 집계 (`GROUP BY resource_id`) | `Account ID`, `ARN` | API 수집 누락 계정·리전·서비스, 비용 기반 우선순위 |
| **1차 코어** | **6. SaaS OAuth** | 기존 `agents` (Okta·Entra ID·Google Workspace) | `App/Client ID`, `Domain` | 인프라 밖 Shadow SaaS / AI 도구 / 미신고 수탁사 |
| **2차 확장** | **5. 외부 노출 (CT/DNS)** | 외부 스크립트 → Webhook / JSON | `Domain`, `IP` | 타 클라우드·외주·개인계정·Dangling DNS |
| **2차 확장** | **4. 코드·시크릿·IaC** | CI/CD / `security-sidecar` → Webhook / JSON | `Hostname`, `Repo` | 직접 설치 DB·외부 DB·소유팀 역추적 |
| **3차 조건부** | **3. DNS·네트워크 로그** | `DataHub` YAML 집계 (`DISTINCT domain, port`) | `Domain`, `IP` | 숨은 Self-hosted DB·미사용 좀비 판별 |

---

## 3. 데이터 모델 (SQLite)

### 3.1 기존 `inventory_systems` 확장 (하위 호환 유지)

기존 컬럼(`id, name, type, environment, owner, has_personal_data, note, created_at, updated_at`)은 유지하고 아래 컬럼만 추가한다. (`type`에는 필요 시 `NETWORK_DEVICE`, `SAAS`, `STORAGE`, `SERVICE` 등을 확장)

```sql
ALTER TABLE inventory_systems ADD COLUMN parent_id TEXT;              -- 상위 자산 ID (태그·스코프 상속용)
ALTER TABLE inventory_systems ADD COLUMN canonical_key TEXT;          -- 정규화 식별자 (ARN, 도메인, App ID 등)
ALTER TABLE inventory_systems ADD COLUMN management_status TEXT NOT NULL DEFAULT 'MANAGED';
-- 'UNIDENTIFIED' | 'MANAGED' | 'DECOMMISSIONING' | 'DECOMMISSIONED' | 'EXCLUDED'
```

### 3.2 구조화 태그 & 커스텀 필드 사전 (`tag_definitions`)

기본 내장 태그(`CORE`, `SECURITY`)와 관리자가 추가하는 커스텀 필드(`CUSTOM`)를 **하나의 사전**으로 관리한다.

```sql
CREATE TABLE IF NOT EXISTS tag_definitions (
  key TEXT PRIMARY KEY,                      -- 예: 'env', 'owner', 'cost_center', 'cia_grade'
  label TEXT NOT NULL,                       -- 화면 표시명 (예: '비용 센터', 'CIA 등급')
  category TEXT NOT NULL,                    -- 'CORE' | 'SECURITY' | 'CUSTOM' (CORE/SECURITY는 삭제 불가)
  value_type TEXT NOT NULL,                  -- 'ENUM' | 'MULTI_ENUM' | 'STRING' | 'NUMBER' | 'BOOLEAN' | 'DATE'
  allowed_values_json TEXT,                  -- ENUM/MULTI_ENUM 허용값 배열 (예: '["상","중","하"]')
  pattern TEXT,                              -- STRING 정규식 검증 (예: '^CC-[0-9]{4}$')
  required INTEGER NOT NULL DEFAULT 0,       -- 1이면 비어 있을 때 '미분류(Untagged)' 경고
  inheritable INTEGER NOT NULL DEFAULT 0,    -- 1이면 parent_id로부터 자동 상속
  authority TEXT NOT NULL DEFAULT 'OBSERVED_OK', -- 'OBSERVED_OK' | 'MANAGED_ONLY'
  applies_to_json TEXT,                      -- 적용 대상 type 배열 (NULL이면 전체 오브젝트)
  external_key_aliases_json TEXT,            -- 외부 태그 키 매핑 (예: '["CostCenter","finops/cost-center"]')
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

#### 기본 시드 태그 (예시)

| `key` | `category` | `value_type` | `required` | `inheritable` | `authority` | 허용값 / 예시 |
| :--- | :--- | :--- | :---: | :---: | :--- | :--- |
| `env` | `CORE` | `ENUM` | O | O | `OBSERVED_OK` | `prod`, `staging`, `dev`, `sandbox` |
| `owner` | `CORE` | `STRING` | O | O | `OBSERVED_OK` | 팀 단위 (`team:payments`) |
| `service` | `CORE` | `STRING` | O | O | `OBSERVED_OK` | `svc:checkout` |
| `data` | `SECURITY` | `MULTI_ENUM` | - | - | `MANAGED_ONLY` | `pii`, `card`, `confidential`, `internal`, `public` |
| `lifecycle` | `CORE` | `ENUM` | - | - | `MANAGED_ONLY` | `active`, `decommissioning`, `decommissioned` |

#### 커스텀 필드 추가 예시 (회사가 자유롭게 등록)

| `key` | `category` | `value_type` | `applies_to_json` | `external_key_aliases_json` | 비고 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `cost_center` | `CUSTOM` | `STRING` | `NULL` (전체) | `["CostCenter","cost-center"]` | FinOps 연계, `pattern: ^CC-\d{4}$` |
| `cia_grade` | `CUSTOM` | `ENUM` | `NULL` (전체) | `["CIA","security-tier"]` | `["1등급","2등급","3등급"]` |
| `maintenance_expires_at` | `CUSTOM` | `DATE` | `["NETWORK_DEVICE","LINUX_HOST"]` | `NULL` | 장비 유지보수 만료일 |
| `db_engine` | `CUSTOM` | `ENUM` | `["DATABASE"]` | `["engine"]` | `["postgresql","mysql","redis","mongodb"]` |

### 3.3 자산 태그 / 커스텀 필드 값 (`asset_tags`)

```sql
CREATE TABLE IF NOT EXISTS asset_tags (
  asset_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,                  -- 스칼라 또는 MULTI_ENUM 배열 JSON
  source TEXT NOT NULL,                      -- 'observed' | 'inferred' | 'managed'
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (asset_id, key, source)
);
CREATE INDEX IF NOT EXISTS idx_asset_tags_key ON asset_tags(key);
```

* **미등록 외부 태그 처리**: 사전에 없는 외부 태그(예: `eks:cluster-name`)도 `source='observed'`로 그대로 보존하되, UI에서 **"커스텀 필드로 승격"** 버튼으로 `tag_definitions`에 바로 편입할 수 있다.
* **관리자 입력 검증**: `source='managed'`로 저장되는 값은 `tag_definitions`의 `value_type`·`allowed_values_json`·`pattern`·`applies_to_json`으로 검증한다.
* **최종 유효값(Effective Tag) 계산 순서**:
  1. `authority = 'MANAGED_ONLY'`: `managed` > (상위 상속 `managed`) > `inferred` > `observed` *(단, `managed`와 `observed`가 다르면 Drift 플래그)*
  2. `authority = 'OBSERVED_OK'`: `managed` > `observed` > (상위 상속) > `inferred`

### 3.4 프레임워크별 심사 스코프 & 승인 (`asset_scope_decisions`)

```sql
CREATE TABLE IF NOT EXISTS asset_scope_decisions (
  asset_id TEXT NOT NULL,
  framework_id TEXT NOT NULL,                -- 'isms-p', 'pci-dss', 'internal-policy' 등
  scope TEXT NOT NULL,                       -- 'IN_SCOPE' | 'OUT_OF_SCOPE' | 'INDIRECT'
  rationale TEXT NOT NULL DEFAULT '',        -- 제외/포함 근거
  approved_by TEXT NOT NULL DEFAULT '',
  approved_at TEXT,
  review_by TEXT,                            -- 재검토 만료일 (YYYY-MM-DD)
  updated_at TEXT NOT NULL,
  PRIMARY KEY (asset_id, framework_id)
);
```

* `parent_id`가 있는 자산은 해당 프레임워크의 스코프가 명시되지 않은 경우 상위 자산의 결정을 상속한다.
* 조회/필터 API에서는 `scope:<framework_id>=in|out|indirect`처럼 파생 태그로 함께 검색할 수 있게 노출한다.

### 3.5 관측 스냅샷 (`observed_assets`) — 대사(Diff) 입력

```sql
CREATE TABLE IF NOT EXISTS observed_assets (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,                      -- 'aws_api' | 'aws_cur' | 'okta_oauth' | 'ct_dns' | 'sidecar' | 'dns_log'
  canonical_key TEXT NOT NULL,               -- ARN, 도메인, App ID 등
  display_name TEXT NOT NULL DEFAULT '',
  asset_type TEXT NOT NULL DEFAULT 'OTHER',
  account_or_tenant TEXT NOT NULL DEFAULT '',
  raw_tags_json TEXT NOT NULL DEFAULT '{}',  -- 외부 원본 태그 (aliases로 자동 매핑)
  monthly_cost REAL,                         -- 청구서 소스에서 집계된 월 비용 (선택)
  owner_hint TEXT NOT NULL DEFAULT '',       -- 레포/생성자 등 힌트
  matched_asset_id TEXT,                     -- inventory_systems.id 매칭 결과
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (source, canonical_key)
);
```

---

## 4. 대사(Diff) & Drift 판정 규칙

| 판정 유형 | 조건 | 의미 / 액션 |
| :--- | :--- | :--- |
| `UNIDENTIFIED` | `observed_assets`에 있음 + `matched_asset_id` 없음 | 미등록 자산 → 비용순 정렬, 인벤토리 등록·분류 |
| `SOURCE_GAP` | `aws_cur`에 있음 + `aws_api`에 없음 | API 수집 누락 계정·리전·서비스 |
| `ZOMBIE_REVIVED` | `DECOMMISSIONED` 자산이 `observed_assets`에 재출현 | 폐기 완료 자산 부활/미삭제 경고 |
| `UNTAGGED` | `MANAGED` 자산에 `required=1` 태그 누락 | 담당자·서비스·환경 등 필수 태그 보완 |
| `TAG_DRIFT` | `MANAGED_ONLY` 키의 `managed` ≠ `observed` | 외부 콘솔에서 무단 변경 의심 |
| `SCOPE_REVIEW_DUE` | `review_by` 도래 또는 `OUT_OF_SCOPE` 자산의 `data=pii`·외부노출·비용 급증 | 제외 사유 재검토 필요 |
| `SHADOW_SAAS` | `okta_oauth`에 있음 + 인벤토리/수탁사 대장에 없음 | 미승인 SaaS·AI 도구 검토 |

---

## 5. 기존 AuditPulse API / 엔진 연동

* **태그·커스텀 필드 사전 API**
  * `GET /api/v1/tag-definitions` — 전체 사전 조회 (`enabled` 필터)
  * `POST /api/v1/tag-definitions` — 커스텀 필드 생성 (관리자 권한)
  * `PUT /api/v1/tag-definitions/:key` — 수정 (값 타입·허용값·별칭·적용 대상·활성화)
  * `DELETE /api/v1/tag-definitions/:key` — `CUSTOM`만 삭제/비활성화
* **자산 태그 · 스코프 API**
  * `GET /api/v1/inventory/:id/effective` — 상속·우선순위가 반영된 최종 태그 + 스코프 + Drift 목록
  * `PUT /api/v1/inventory/:id/tags` — `managed` 태그 일괄 저장 (사전 검증 포함)
  * `PUT /api/v1/inventory/:id/scopes/:frameworkId` — 스코프 및 승인·제외 사유 저장
* **관측 수집 · 대사 API**
  * `POST /api/v1/discovery/ingest` — `agents` / `DataHub` / Webhook이 표준 요약 스냅샷 전송
  * `GET /api/v1/discovery/reconcile` — 4장의 Diff/Drift 결과 및 요약 카운트 조회
  * `POST /api/v1/discovery/observed/:id/promote` — 관측 자산을 `inventory_systems`로 승격(등록) 또는 기존 자산에 매핑
* **기존 리포트·집계 연계**
  * `GET /api/v1/certification/package`: `IN_SCOPE`는 본문 자산 명세로, `OUT_OF_SCOPE`는 **"범위 제외 자산 및 사유서"** 시트로 분리 출력.
  * `aggregator.ts` (후속): 에이전트/노드를 `inventory_systems.id`와 연결해 `OUT_OF_SCOPE` 자산의 실패 팩트가 다른 프레임워크 준수율에 섞이지 않도록 스코프 필터링 적용.

---

## 6. 권장 구현 순서 (점진적)

1. **Phase 1 (기반) — 완료**: `inventory_systems` 확장 + `tag_definitions`(커스텀 필드) + `asset_tags`(상속·우선순위·검증) + `asset_scope_decisions` + 인벤토리 UI
2. **Phase 1-b (암호화 수집기 설정) — 완료**: `collector_configs` 테이블 + `AES-256-GCM (APENC1)` 암호화 저장(`EVIDENCE_ENCRYPTION_KEY`) + 마스킹 API(`COMPLIANCE_ROLES`) + `CollectorConfigPanel` UI (커넥터 9종 스키마 + 커스텀 시크릿 키)
3. **Phase 1-c (외부 자산 API) — 완료**: `/api/v1/external/assets` (단건 Upsert · 배치 `bulk` · 조회 · 하드/소프트 삭제). UI에서 등록한 `WEBHOOK_INGEST`의 `sharedSecret`(`Bearer` 또는 `X-API-Key`)과 선택적 `allowedIpCidr`로 최소 권한 인증.
4. **Phase 2 (대사 엔진)**: `observed_assets` + `POST /discovery/ingest` + `GET /discovery/reconcile` + 승격/매핑 UI + 외부 태그 자동 별칭 매핑
5. **Phase 3 (1차 소스 연결)**: AWS API 에이전트 목록 보고, CUR DataHub 집계 YAML 팩, Okta/Entra ID OAuth 앱 수집 (`collector_configs` 연동)
6. **Phase 4 (증적·확장)**: 심사 제출 패키지에 제외 사유 시트 분리, `aggregator.ts` 스코프 필터링, 2차 소스(CT/DNS, 시크릿/sidecar) 연결

---

## 7. 외부 자산 API 사용 예시 (`/api/v1/external/assets`)

먼저 **데이터 인벤토리 → 수집기 연결 설정 (암호화)**에서 `WEBHOOK_INGEST` 커넥터를 추가하고 `sharedSecret`(필요 시 `allowedIpCidr`)을 저장합니다. 이 토큰은 오직 `/api/v1/external/assets`에만 유효합니다.

```bash
# 1. 단건 추가/수정 (canonicalKey 또는 name 기준 Upsert)
curl -X POST http://localhost:4000/api/v1/external/assets \
  -H "Authorization: Bearer <SHARED_SECRET>" \
  -H "Content-Type: application/json" \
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
curl -X DELETE "http://localhost:4000/api/v1/external/assets?canonicalKey=arn:aws:rds:ap-northeast-2:123456789012:db:payment-prod" \
  -H "X-API-Key: <SHARED_SECRET>"

# 3. 배치 추가/수정/삭제 (최대 500건)
curl -X POST http://localhost:4000/api/v1/external/assets/bulk \
  -H "Authorization: Bearer <SHARED_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{
    "upsert": [{ "name": "cache-01", "type": "DATABASE", "environment": "PROD" }],
    "delete": [{ "name": "old-host", "mode": "soft" }]
  }'
```
