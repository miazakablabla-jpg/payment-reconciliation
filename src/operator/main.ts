import { operatorConfig } from '../shared/config.ts';
import { createPool, migrate } from '../shared/db.ts';
import { buildOperator, startOperatorWorker } from './app.ts';

const config = operatorConfig();
const pool = createPool(config.databaseUrl, 'operator', 10);
await migrate(pool, 'operator', new URL('./schema.sql', import.meta.url));

const app = buildOperator(pool, config);
const stopWorker = startOperatorWorker(pool, config);
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`Operator mock is listening on http://localhost:${config.port}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await app.close();
  await stopWorker();
  await pool.end();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
