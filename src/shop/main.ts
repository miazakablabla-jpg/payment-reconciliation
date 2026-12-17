import { shopConfig } from '../shared/config.ts';
import { createPool, migrate } from '../shared/db.ts';
import { buildShop } from './app.ts';
import { InboxWorker } from './inbox.ts';
import { createOperatorClient } from './operatorClient.ts';
import { reconcile, scheduleReconciliation, type Trigger } from './reconciliation.ts';

const config = shopConfig();
const pool = createPool(config.databaseUrl, 'shop', config.poolSize);
await migrate(pool, 'shop', new URL('./schema.sql', import.meta.url));

const operator = createOperatorClient(config.operatorUrl, config.operatorApiKey);
const inbox = new InboxWorker(pool, config.inboxConcurrency);

async function runReconciliation(trigger: Trigger) {
  const summary = await reconcile(pool, operator, trigger, {
    graceMs: trigger === 'manual' ? 0 : config.reconcileGraceMs,
    overlapMs: config.reconcileOverlapMs,
    abandonAfterMs: config.abandonAfterMs,
  });
  if (summary?.error) console.error(`Reconciliation run ${summary.id} failed:`, summary.error);
  else if (summary && summary.recovered + summary.issues > 0) {
    console.log(`Reconciliation run ${summary.id}: recovered ${summary.recovered}, issues ${summary.issues}`);
  }
  return summary;
}

const app = buildShop({ pool, operator, config, onEventStored: () => inbox.wake(), runReconciliation });
await app.listen({ port: config.port, host: '0.0.0.0' });
inbox.start();
const stopSchedule = scheduleReconciliation(runReconciliation, config.reconcileIntervalMs);
console.log(`Shop is listening on http://localhost:${config.port}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await app.close();
  await stopSchedule();
  await inbox.stop();
  await pool.end();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
