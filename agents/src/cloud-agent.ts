import os from 'node:os';
import { runCollectorAgent, type AgentDefinition } from './baseAgent.js';
import { isDemoMode } from './collect.js';
import { AWS_COLLECTOR_NAMES, awsCollectors, createAwsClients, type AwsClients } from './collectors/aws.js';
import {
  awsMultiAccountCollectors,
  createAssumeRoleClientFactory,
  loadAwsAccounts,
  type AwsAccountConfig,
  type AwsClientFactory,
} from './collectors/awsMulti.js';


/** 데모/시연 전용: 고정값(및 --drift 시 취약 상태)을 보고한다. 실제 환경 점검이 아니다. */
export function createCloudDemoDefinition(drift = false): AgentDefinition {
  return {
    hostIdentifier: 'aws-prod-ap-northeast-2',
    displayName: 'Cloud Agent (AWS Prod VPC)',
    agentType: 'AGENT_TYPE_CLOUD_AWS',
    networkZone: 'NETWORK_ZONE_CLOUD_VPC',
    capabilities: ['aws_iam', 'aws_s3', 'aws_cloudtrail', 'aws_alb_tls', 'aws_kms_rds'],
    labels: {
      env: 'prod',
      provider: 'aws',
      region: 'ap-northeast-2',
    },
    collectors: [
      {
        name: 'demo',
        run: () => {
      const mfaEnabled = !drift;
      const publicBlocked = !drift;
      const retentionDays = 730;
      const tlsVersion = 'TLS_1_3';
      const encryptedFields = ['PASSWORD_HASH', 'UNIQUE_ID', 'BANK_ACCOUNT'];

      return [
        {
          factKey: 'company.uses_cloud',
          collectorName: 'aws_iam',
          targetResource: 'aws://account/prod',
          value: true,
          valueKind: 'bool',
          rawSnapshotForHash: { account: 'prod', provider: 'aws' },
        },
        {
          factKey: 'tech.admin_mfa_enabled',
          collectorName: 'aws_iam',
          targetResource: 'iam://root-and-admins',
          value: mfaEnabled,
          valueKind: 'bool',
          rawSnapshotForHash: { iamAdminCount: 6, mfaEnabledCount: mfaEnabled ? 6 : 5 },
        },
        {
          factKey: 'tech.password_min_length',
          collectorName: 'aws_iam',
          targetResource: 'iam://account-password-policy',
          value: 12,
          valueKind: 'int',
          rawSnapshotForHash: { minimumPasswordLength: 12, requireSymbols: true, requireNumbers: true },
        },
        {
          factKey: 'tech.password_complexity_types',
          collectorName: 'aws_iam',
          targetResource: 'iam://account-password-policy',
          value: 3,
          valueKind: 'int',
          rawSnapshotForHash: { complexityClasses: ['upper', 'lower', 'number', 'symbol'] },
        },
        {
          factKey: 'tech.cloud_public_storage_blocked',
          collectorName: 'aws_s3',
          targetResource: 's3://account-public-access-block',
          value: publicBlocked,
          valueKind: 'bool',
          rawSnapshotForHash: {
            blockPublicAcls: publicBlocked,
            ignorePublicAcls: publicBlocked,
            blockPublicPolicy: publicBlocked,
            restrictPublicBuckets: publicBlocked,
          },
        },
        {
          factKey: 'tech.access_log_retention_days',
          collectorName: 'aws_cloudtrail',
          targetResource: 'cloudtrail://org-audit-trail',
          value: retentionDays,
          valueKind: 'int',
          rawSnapshotForHash: { trailName: 'org-audit-trail', s3ObjectLockDays: retentionDays },
        },
        {
          factKey: 'tech.access_log_monthly_audit_enabled',
          collectorName: 'aws_cloudtrail',
          targetResource: 'cloudtrail://monthly-review-rule',
          value: true,
          valueKind: 'bool',
          rawSnapshotForHash: { eventBridgeSchedule: 'cron(0 9 1 * ? *)' },
        },
        {
          factKey: 'tech.tls_min_version',
          collectorName: 'aws_alb_tls',
          targetResource: 'alb://prod-ingress-https',
          value: tlsVersion,
          valueKind: 'enum',
          rawSnapshotForHash: { sslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06' },
        },
        {
          factKey: 'tech.encrypted_fields',
          collectorName: 'aws_kms_rds',
          targetResource: 'kms://prod-pii-key',
          value: encryptedFields,
          valueKind: 'list',
          rawSnapshotForHash: { kmsKeyRotation: true, encryptedFields },
        },
      ];
        },
      },
    ],
  };
}

/**
 * 실수집 Cloud(AWS) 에이전트. 읽기 전용 IAM 권한만 필요하다.
 *  - iam:GetAccountPasswordPolicy, iam:GenerateCredentialReport, iam:GetCredentialReport, iam:GetAccountSummary
 *  - sts:GetCallerIdentity, s3:GetAccountPublicAccessBlock, s3:GetLifecycleConfiguration
 *  - cloudtrail:DescribeTrails, cloudtrail:GetTrailStatus
 *  - elasticloadbalancing:DescribeLoadBalancers, elasticloadbalancing:DescribeListeners
 *  - ec2:DescribeNetworkInterfaces, ec2:DescribeSecurityGroups, ec2:DescribeVolumes, ec2:GetEbsEncryptionByDefault
 *  - rds:DescribeDBInstances, kms:ListKeys, kms:DescribeKey, kms:GetKeyRotationStatus
 *  - guardduty:ListDetectors, guardduty:GetDetector
 * (대상은 AWS_REGION 한 개 리전이다. 여러 리전은 리전별로 에이전트를 실행하며, 서버가 최악값으로 집계한다.)
 * 값을 판단할 수 없는 항목은 보고하지 않으며(서버에서 UNKNOWN), 수집기별 상태는 Heartbeat로 전달된다.
 */
export function createCloudAgentDefinition(clients: AwsClients = createAwsClients()): AgentDefinition {
  const region = process.env.AWS_REGION ?? 'ap-northeast-2';
  return {
    hostIdentifier: process.env.AGENT_HOST_ID ?? `aws-${region}`,
    displayName: `Cloud Agent (AWS ${region})`,
    agentType: 'AGENT_TYPE_CLOUD_AWS',
    networkZone: 'NETWORK_ZONE_CLOUD_VPC',
    capabilities: [...AWS_COLLECTOR_NAMES],
    labels: { provider: 'aws', region, mode: 'live', reporter: os.hostname() },
    collectors: awsCollectors(clients),
  };
}

/**
 * 다계정 Cloud(AWS) 에이전트: 에이전트 1개가 `AGENT_AWS_ACCOUNTS`(또는 `AGENT_AWS_ACCOUNTS_FILE`)의 모든 계정을
 * AssumeRole(`AGENT_AWS_ASSUME_ROLE_NAME`, 기본 AuditPulseReadOnly)로 순회한다. 관측 대상은 `account:<ID>`로 보고된다.
 * 인벤토리 자산의 canonicalKey를 같은 값으로 두면 서버가 태그 그룹·스코프를 적용한다.
 */
export function createMultiAccountCloudAgentDefinition(
  accounts: AwsAccountConfig[],
  clientFor: AwsClientFactory = createAssumeRoleClientFactory(),
  opts?: { sleep?: (ms: number) => Promise<void> },
): AgentDefinition {
  const region = process.env.AWS_REGION ?? 'ap-northeast-2';
  return {
    hostIdentifier: process.env.AGENT_HOST_ID ?? `aws-multi-${region}`,
    displayName: `Cloud Agent (AWS ${accounts.length} accounts · ${region})`,
    agentType: 'AGENT_TYPE_CLOUD_AWS',
    networkZone: 'NETWORK_ZONE_CLOUD_VPC',
    capabilities: [...AWS_COLLECTOR_NAMES],
    labels: { provider: 'aws', region, mode: 'live', accounts: String(accounts.length), reporter: os.hostname() },
    collectors: awsMultiAccountCollectors(accounts, clientFor, { sleep: opts?.sleep }),
  };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const drift = process.argv.includes('--drift') || process.env.AGENT_DRIFT === 'true';
  const accounts = isDemoMode() ? [] : loadAwsAccounts();
  const definition = isDemoMode()
    ? createCloudDemoDefinition(drift)
    : accounts.length > 0
      ? createMultiAccountCloudAgentDefinition(accounts)
      : createCloudAgentDefinition();
  runCollectorAgent(definition).catch((err) => {
    console.error('[Cloud Agent] 실행 실패:', err);
    process.exit(1);
  });
}
