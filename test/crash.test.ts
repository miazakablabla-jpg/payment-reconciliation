import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { freePort } from '../scripts/postgres.ts';
import { createDatabase, waitFor } from './support.ts';

const PAYMENTS = 60;
const AMOUNT = 1_000;

let database: Awaited<ReturnType<typeof createDatabase>>;
let env: NodeJS.ProcessEnv;
let shopUrl: string;
let shop: ChildProcess;
let operator: ChildProcess;

async function start(file: string, healthUrl: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [file], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`${file} exited with ${child.exitCode}`);
    return fetch(healthUrl).then((response) => response.ok, () => false);
  }, 20_000);
  return child;
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${shopUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await response.json()) as T;
}

before(async () => {
  database = await createDatabase();
  const shopPort = await freePort();
  const operatorPort = await freePort();
  shopUrl = `http://127.0.0.1:${shopPort}`;
  env = {
    ...process.env,
    DATABASE_URL: database.url,
    SHOP_PORT: String(shopPort),
    OPERATOR_PORT: String(operatorPort),
    OPERATOR_URL: `http://127.0.0.1:${operatorPort}`,
    WEBHOOK_URL: `${shopUrl}/webhooks/operator`,
    SETTLE_AFTER_MS: '300',
    MAX_DELIVERY_ATTEMPTS: '2',
    RECONCILE_INTERVAL_MS: '500',
    RECONCILE_GRACE_MS: '1000',
  };
  operator = await start('src/operator/main.ts', `${env.OPERATOR_URL}/healthz`);
  shop = await start('src/shop/main.ts', `${shopUrl}/healthz`);
});

after(async () => {
  await Promise.all([kill(shop), kill(operator)]);
  await database.drop();
});

interface Overview {
  customer: { balance: number };
  operations: { id: string; status: string; resolved_by: string | null }[];
}

test('магазин убит через SIGKILL во время потока вебхуков: после запуска все деньги на месте', async () => {
  const customer = await api<{ id: string }>('/api/customers', { name: 'Авария' });
  const topups = await Promise.all(
    Array.from({ length: PAYMENTS }, (_, index) =>
      api<{ id: string }>(`/api/customers/${customer.id}/topups`, {
        amount: AMOUNT,
        simulation: index % 2 === 0 ? { delivery: 'normal' } : { delivery: 'delayed', delayMs: 700 },
      }),
    ),
  );
  await waitFor(async () => {
    const { operations } = await api<Overview>(`/api/customers/${customer.id}`);
    return operations.some((operation) => operation.status === 'succeeded');
  });
  await kill(shop);
  await sleep(4_000);

  shop = await start('src/shop/main.ts', `${shopUrl}/healthz`);
  const overview = await waitFor(async () => {
    const current = await api<Overview>(`/api/customers/${customer.id}`);
    return current.operations.every((operation) => operation.status === 'succeeded') && current;
  }, 20_000);

  const recovered = overview.operations.filter((operation) => operation.resolved_by === 'reconciliation');
  assert.equal(overview.operations.length, PAYMENTS);
  assert.equal(overview.customer.balance, PAYMENTS * AMOUNT);
  assert.ok(recovered.length > 0);
  console.log(`Вебхуками зачислено ${PAYMENTS - recovered.length}, сверкой восстановлено ${recovered.length}`);

  for (const topup of topups) await api(`/api/demo/topups/${topup.id}/resend-webhook`, {});
  await waitFor(async () => {
    const { events } = await api<{ events: { deliveries: number }[] }>('/api/reconciliation');
    const { queue } = await api<{ queue: { queued: number } }>('/api/reconciliation');
    return events.length > 0 && queue.queued === 0;
  });
  await sleep(1_500);

  const final = await api<Overview>(`/api/customers/${customer.id}`);
  assert.equal(final.customer.balance, PAYMENTS * AMOUNT);
  assert.equal((await api<{ consistent: boolean }>('/api/audit')).consistent, true);
});
