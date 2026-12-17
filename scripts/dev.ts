import { spawn, type ChildProcess } from 'node:child_process';
import pg from 'pg';
import { operatorConfig, shopConfig } from '../src/shared/config.ts';
import { isPortOpen } from './postgres.ts';

const POSTGRES_PORT = 54329;
let stopPostgres = async () => {};

async function startLocalPostgres(): Promise<string> {
  const server = spawn(process.execPath, ['scripts/postgres-server.ts', '.data/postgres', String(POSTGRES_PORT)], {
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = new Promise<void>((done) => server.once('exit', () => done()));
  stopPostgres = async () => {
    server.kill('SIGTERM');
    await exited;
  };
  return new Promise((done, fail) => {
    server.once('message', (message) => done((message as { url: string }).url));
    server.once('exit', () => fail(new Error('Local PostgreSQL did not start')));
  });
}

const { port: shopPort } = shopConfig();
const { port: operatorPort } = operatorConfig();
for (const port of [shopPort, operatorPort]) {
  if (await isPortOpen(port)) {
    console.error(`Port ${port} is busy. Stop the other process or set SHOP_PORT, OPERATOR_PORT, OPERATOR_URL and WEBHOOK_URL.`);
    process.exit(1);
  }
}

let databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  if (await isPortOpen(POSTGRES_PORT)) {
    databaseUrl = `postgres://postgres:postgres@localhost:${POSTGRES_PORT}/payments`;
    console.log(`Using PostgreSQL that already runs on port ${POSTGRES_PORT}`);
  } else {
    console.log('Starting local PostgreSQL, the first start takes a few seconds');
    const serverUrl = await startLocalPostgres();
    databaseUrl = `${serverUrl}payments`;
    const admin = new pg.Client({ connectionString: `${serverUrl}postgres` });
    await admin.connect();
    const existing = await admin.query(`SELECT 1 FROM pg_database WHERE datname = 'payments'`);
    if (existing.rowCount === 0) await admin.query('CREATE DATABASE payments');
    await admin.end();
  }
}

const env = { ...process.env, DATABASE_URL: databaseUrl };
const services: ChildProcess[] = ['src/operator/main.ts', 'src/shop/main.ts'].map((file) =>
  spawn(process.execPath, [file], { env, stdio: 'inherit' }),
);

let stopping = false;
async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  await Promise.all(
    services.map(
      (service) =>
        new Promise<void>((done) => {
          if (service.exitCode !== null || service.signalCode !== null) return done();
          service.once('exit', () => done());
          service.kill('SIGTERM');
        }),
    ),
  );
  await stopPostgres();
  process.exitCode = code;
}

for (const service of services) service.once('exit', (code) => void shutdown(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.removeAllListeners(signal);
  process.on(signal, () => void shutdown(0));
}
