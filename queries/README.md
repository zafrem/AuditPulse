# AuditPulse DataHub 선언형 쿼리 팩 가이드

회사마다 **Snowflake · Splunk · 사내 데이터 레이크**의 DB명, 인덱스명, 컬럼명, 코드값이 모두 다릅니다.
AuditPulse는 **표준 출력 계약(Canonical Result Contract)**과 **선언형 YAML 쿼리 팩**을 분리하여, **TypeScript 코드를 한 줄도 수정하지 않고** YAML 파일만 회사 스키마에 맞춰 연동할 수 있도록 설계했습니다. 수집된 공통 팩트는 ISMS-P · ISO 27001 · SOC 2 · 사내 보안정책 평가에 동시에 활용됩니다.

---

## 1. 표준 출력 계약 (Canonical Result Contract)

모든 쿼리는 반드시 **1행의 집계 결과**만 반환해야 하며, 아래 컬럼(대소문자 무시)을 포함합니다.

| 컬럼명 (기본값) | 필수 여부 | 설명 |
| --- | --- | --- |
| `val` (`valueColumn`으로 변경 가능) | 필수 | AuditPulse Fact 스키마에 매핑될 집계 결과값 (`bool`, `int`, `double`, `enum`, `list`, `date`) |
| `observed_at` (`observedAtColumn`으로 변경 가능) | 권장 | 업스트림 원천 데이터의 최신 시각(ISO-8601). `maxAgeHours`(기본 48시간) 초과 시 `UPSTREAM_STALE`로 건너뛰어 서버가 `UNKNOWN` 처리 |
| `target` (`targetColumn`으로 변경 가능) | 선택 | 증적 대상 리소스 식별자 (미반환 시 YAML의 `targetResource` 사용) |

---

## 2. 회사별 스키마 차이 흡수 방법

1. **DB·스키마·인덱스명 변수화 (`vars`)**
   ```yaml
   vars:
     db: SEC_LAKE
     schema: COMPLIANCE
     lookback_hours: 48
   ```
   쿼리 본문에서 `{{db}}.{{schema}}.TABLE_NAME` 형태로 참조합니다. (허용 문자 외 주입 시도 시 자동 차단)
2. **코드값 표준화 (`valueMap`)**
   회사별 표기가 달라도 `valueMap`으로 AuditPulse 표준 값으로 치환할 수 있습니다.
   ```yaml
   valueKind: enum
   valueMap:
     "TLSv1.3": "TLS_1_3"
     "TLSv1.2": "TLS_1_2"
   ```
   - `bool`: `true/false`, `1/0`, `Y/N`, `YES/NO`, `ON/OFF`, `ENABLED/DISABLED`, `PASS/FAIL` 자동 변환
   - `list`: 배열, JSON 배열 문자열, 콤마(`,`) 구분 문자열 모두 지원
3. **데이터 허브 종류 무관 (`driver`)**
   - `snowflake`: Snowflake SQL REST API (`/api/v2/statements`)
   - `splunk`: Splunk REST API (`/services/search/jobs`, `exec_mode=oneshot`)
   - `http_json`: 사내 커스텀 데이터 게이트웨이(BigQuery/Databricks/ClickHouse/Trino 등 래핑 API) — `POST` `{ query, factKey, vars }` → `{ queryId, rows: [{ val, observed_at }] }`

---

## 3. 내장 보안 가드 (Read-Only & No-PII)

- **Read-Only 쿼리 검증**: SQL은 `SELECT`/`WITH`로만 시작해야 하며 `INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/MERGE/TRUNCATE/GRANT/REVOKE/EXEC/CALL/COPY INTO` 및 세미콜론(`;`) 다중 문장을 실행 전 차단합니다. Splunk는 `| delete`, `| outputlookup`, `| outputcsv`, `| collect`, `| sendemail`, `| script`, `| run`을 차단합니다.
- **원문 덤프 차단**: 결과가 **2행 이상**이면 `DATAHUB_MULTI_ROW_BLOCKED`로 보고를 거부합니다. 스칼라 문자열이 **512자를 초과**하면 `DATAHUB_PAYLOAD_TOO_LARGE`로 차단합니다.
- **업스트림 신선도 검증**: 데이터 레이크 수집 파이프라인이 멈춰 `observed_at`이 `maxAgeHours`를 넘기면 오래된 `PASS`를 보고하지 않고 `UPSTREAM_STALE`로 건너뜁니다.
- **증적 무결성**: 실행된 쿼리의 SHA-256 해시, DataHub가 발급한 `queryId`(Snowflake `statementHandle` / Splunk `sid`), 집계 결과 스냅샷 해시가 gRPC `ReportFacts`에 함께 기록됩니다.

---

## 4. 빠른 시작

```bash
# 1. 예시 쿼리 팩 복사 및 회사 테이블/인덱스명에 맞게 수정
cp queries/snowflake.example.yaml queries/snowflake.prod.yaml

# 2. 외부 연결 없이 YAML 문법·변수 치환·Read-Only 정책 사전 검증
AGENT_DATAHUB_QUERY_PACK=queries/snowflake.prod.yaml npm run agents:datahub:validate

# 3. 1회 수집 및 Agent Manager(50051) 전송 테스트
AGENT_DATAHUB_QUERY_PACK=queries/snowflake.prod.yaml npm run agents:datahub:once

# 4. 상시 수집 데몬 실행
AGENT_DATAHUB_QUERY_PACK=queries/snowflake.prod.yaml npm run agents:datahub
```

필요한 환경변수는 루트 [`.env.example`](../.env.example)의 `DataHub 수집기` 섹션을 참고하세요.

> **중앙 Data Lake / SIEM이 없는 경우**: EDR·MDM·VPN·패치·SCM 솔루션이 직접 `POST /events`로 JSON을 전송해 요약 보고하는 초경량 Webhook 수신기(`npm run agents:receiver`)를 사용할 수 있습니다. 자세한 내용은 루트 [`README.md`](../README.md)를 참고하세요.


---

## 대규모 환경: 대상별 보고 (`perTarget`)

계정·DB가 수백~수천 개이면 쿼리를 대상 수만큼 만들 수 없습니다. `perTarget: true`를 주면 **결과 행 1개 = 대상 1개**로 보고합니다.

```yaml
- factKey: tech.admin_mfa_enabled
  valueKind: bool
  perTarget: true
  targetColumn: db_name     # 필수. 인벤토리 자산의 canonicalKey와 같게 맞추면 태그 그룹·스코프가 적용됩니다.
  maxTargets: 5000          # 기본 5000, 최대 20000
  query: SELECT db_name, mfa_on AS val, last_seen AS observed_at FROM {{db}}.{{schema}}.DB_STATUS
```

- 각 행은 **집계된 상태값**이어야 합니다(원문 로그 금지). 값이 512자를 넘으면 기존처럼 차단됩니다.
- 대상 이름이 비었거나 240자 초과, 중복(어느 값이 맞는지 알 수 없음), `observed_at`이 `maxAgeHours`를 넘은 행, 값 변환 오류 행은 **그 대상만** 보고하지 않습니다. 나머지는 보고하고 건너뛴 개수를 Heartbeat 경고(`SKIPPED:<개수>:<코드>`)로 알립니다.
- 상한 초과나 드라이버의 결과 분할(Snowflake 파티션·Splunk 행 수 상한)은 `TRUNCATED` 경고를 냅니다. 보고 가능한 대상이 하나도 없으면 해당 수집기는 판단 불가(`UNKNOWN`)로 처리됩니다.
- `perTarget`를 쓰지 않는 쿼리는 여전히 2행 이상이면 차단됩니다.
