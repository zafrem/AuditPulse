import { AuditPulseStore } from './db.js';
import { ContinuousMonitor } from './scheduler.js';
import { seedDemoData } from './engine/demoData.js';

async function main() {
  const store = new AuditPulseStore();
  const monitor = new ContinuousMonitor(store);
  const result = await seedDemoData(store, monitor, 'CLI_DEMO_SEED');
  console.log('[AuditPulse] 데모 데이터 적재 완료:');
  console.log(JSON.stringify(result.summary, null, 2));
}

main().catch((err) => {
  console.error('[AuditPulse] 데모 데이터 적재 실패:', err);
  process.exit(1);
});
