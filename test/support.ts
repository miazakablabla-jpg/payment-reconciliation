import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import type { OperatorConfig } from '../src/shared/config.ts';
import { createPool, migrate, type Pool } from '../src/shared/db.ts';
import type { OperatorEvent, OperatorPayment, Simulation } from '../src/shared/operatorTypes.ts';
import { sign } from '../src/shared/signature.ts';
import { buildOperator, startOperatorWorker } from '../src/operator/app.ts';
import { buildShop } from '../src/shop/app.ts';
import { InboxWorker } from '../src/shop/inbox.ts';
import { createOperatorClient, type OperatorClient } from '../src/shop/operatorClient.ts';
import { createCustomer } from '../src/shop/orders.ts';
import { reconcile, type ReconcileOptions } from '../src/shop/reconciliation.ts';
import { getTopup, startTopup, type Topup } from '../src/shop/topups.ts';

export const API_KEY = 'test-key';
export const SECRET = 'test-secret';

export async function createDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('Run the tests with "npm test"');
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const execute = async (sql: string) => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    await client.query(sql);
    await client.end();
  };
  await execute(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return { url: url.href, drop: () => execute(`DROP DATABASE ${name} WITH (FORCE)`) };
}

export async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`Condition was not met in ${timeoutMs} ms`);
}

export interface World {
  shopPool: Pool;
  operatorPool: Pool;
  shop: FastifyInstance;
  operator: OperatorClient;
  topup: (customerId: string, amount: number, simulation?: Partial<Simulation>) => Promise<Topup>;
  customer: (funds?: number) => Promise<string>;
  balance: (customerId: string) => Promise<number>;
  status: (topupId: string) => Promise<string>;
  settled: (topupId: string) => Promise<OperatorPayment>;
  sendWebhook: (event: OperatorEvent) => Promise<number>;
  reconcile: (options?: Partial<ReconcileOptions>, operator?: OperatorClient) => ReturnType<typeof reconcile>;
  audit: () => Promise<{ consistent: boolean }>;
  close: () => Promise<void>;
}

export async function createWorld(): Promise<World> {
  const database = await createDatabase();
  const shopPool = createPool(database.url, 'shop', 20);
  const operatorPool = createPool(database.url, 'operator', 10);
  await migrate(shopPool, 'shop', new URL('../src/shop/schema.sql', import.meta.url));
  await migrate(operatorPool, 'operator', new URL('../src/operator/schema.sql', import.meta.url));

  const operatorSettings: OperatorConfig = {
    port: 0,
    databaseUrl: database.url,
    apiKey: API_KEY,
    webhookUrl: '',
    webhookSecret: SECRET,
    settleAfterMs: 0,
    maxDeliveryAttempts: 3,
  };
  const operatorApp = buildOperator(operatorPool, operatorSettings);
  const operatorUrl = await operatorApp.listen({ port: 0, host: '127.0.0.1' });
  const operator = createOperatorClient(operatorUrl, API_KEY);

  const runReconciliation = (options: Partial<ReconcileOptions> = {}, client = operator) =>
    reconcile(shopPool, client, 'manual', { graceMs: 0, overlapMs: 60_000, abandonAfterMs: 120_000, ...options });
  const inbox = new InboxWorker(shopPool, 8);
  const shop = buildShop({
    pool: shopPool,
    operator,
    config: { webhookSecret: SECRET, webhookToleranceMs: 300_000, demoMode: true },
    onEventStored: () => inbox.wake(),
    runReconciliation: () => runReconciliation(),
  });
  operatorSettings.webhookUrl = `${await shop.listen({ port: 0, host: '127.0.0.1' })}/webhooks/operator`;
  inbox.start();
  const stopOperatorWorker = startOperatorWorker(operatorPool, operatorSettings);

  const world: World = {
    shopPool,
    operatorPool,
    shop,
    operator,
    topup: async (customerId, amount, simulation) =>
      (await startTopup(shopPool, operator, { customerId, amount, idempotencyKey: randomUUID(), simulation })).topup,
    customer: async (funds = 0) => {
      const { id } = await createCustomer(shopPool, 'Тест');
      if (funds > 0) {
        await world.topup(id, funds);
        await waitFor(async () => (await world.balance(id)) === funds);
      }
      return id;
    },
    balance: async (customerId) => {
      const result = await shopPool.query<{ balance: number }>('SELECT balance FROM customers WHERE id = $1', [
        customerId,
      ]);
      return result.rows[0]!.balance;
    },
    status: async (topupId) => (await getTopup(shopPool, topupId))!.status,
    settled: (topupId) =>
      waitFor(async () => {
        const [payment] = await operator.findByReferences([topupId]);
        return payment && payment.status !== 'pending' ? payment : null;
      }),
    sendWebhook: async (event) => {
      const payload = JSON.stringify(event);
      const response = await shop.inject({
        method: 'POST',
        url: '/webhooks/operator',
        headers: { 'content-type': 'application/json', 'operator-signature': sign(SECRET, payload) },
        payload,
      });
      return response.statusCode;
    },
    reconcile: runReconciliation,
    audit: async () => (await shop.inject('/api/audit')).json(),
    close: async () => {
      await stopOperatorWorker();
      await shop.close();
      await inbox.stop();
      await operatorApp.close();
      await Promise.all([shopPool.end(), operatorPool.end()]);
      await database.drop();
    },
  };
  return world;
}

export function eventFor(payment: OperatorPayment, id = `evt_${randomUUID()}`): OperatorEvent {
  return {
    id,
    type: payment.status === 'failed' ? 'payment.failed' : 'payment.succeeded',
    created_at: payment.updated_at,
    data: payment,
  };
}

export async function eventResult(pool: Pool, eventId: string): Promise<string> {
  return waitFor(async () => {
    const result = await pool.query<{ result: string }>(
      `SELECT result FROM webhook_events WHERE id = $1 AND status = 'processed'`,
      [eventId],
    );
    return result.rows[0]?.result;
  });
}
