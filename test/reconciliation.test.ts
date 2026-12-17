import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { OperatorUnavailable, type OperatorClient } from '../src/shop/operatorClient.ts';
import { getTopup, startTopup } from '../src/shop/topups.ts';
import { createWorld, eventFor, eventResult, waitFor, type World } from './support.ts';

let world: World;
beforeEach(async () => {
  world = await createWorld();
});
afterEach(() => world.close());

const unavailable = async (): Promise<never> => {
  throw new OperatorUnavailable('connection refused');
};

async function items(): Promise<{ topup_id: string; action: string; webhook_result: string | null }[]> {
  return (await world.shop.inject('/api/reconciliation')).json().items;
}

test('сверка восстанавливает потерянный вебхук, а опоздавший вебхук не меняет остаток', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
  await world.settled(topup.id);
  assert.equal(await world.balance(customer), 0);

  const summary = await world.reconcile();
  assert.equal(summary!.recovered, 1);
  assert.equal(await world.balance(customer), 10_000);
  assert.equal((await getTopup(world.shopPool, topup.id))!.resolved_by, 'reconciliation');
  assert.deepEqual((await items()).map(({ topup_id, action }) => ({ topup_id, action })), [
    { topup_id: topup.id, action: 'credited' },
  ]);

  const resent = await world.shop.inject({ method: 'POST', url: `/api/demo/topups/${topup.id}/resend-webhook` });
  assert.equal(resent.statusCode, 202);
  await waitFor(async () => (await items())[0]?.webhook_result === 'unchanged');
  assert.equal(await world.balance(customer), 10_000);

  assert.equal((await world.reconcile())!.recovered, 0);
  assert.equal((await items()).length, 1);
  assert.equal((await world.audit()).consistent, true);
});

test('сверка и вебхук одновременно зачисляют платёж один раз', async () => {
  for (let round = 0; round < 15; round += 1) {
    const customer = await world.customer();
    const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
    const event = eventFor(await world.settled(topup.id));
    await Promise.all([world.sendWebhook(event), world.reconcile(), world.reconcile()]);
    await eventResult(world.shopPool, event.id);
    assert.equal(await world.balance(customer), 10_000);
  }
  assert.equal((await world.audit()).consistent, true);
});

test('сверка проходит все страницы оператора', async () => {
  const customer = await world.customer();
  await world.shopPool.query(
    `INSERT INTO topups (customer_id, idempotency_key, amount, status)
     SELECT $1, n::text, 100, 'pending' FROM generate_series(1, 450) n`,
    [customer],
  );
  await world.shopPool.query(
    `INSERT INTO operator.payments (id, reference, amount, currency, status, outcome, delivery, settle_at)
     SELECT 'pay_' || id, id::text, amount, currency, 'succeeded', 'succeeded', 'lost', now() FROM shop.topups`,
  );
  const summary = await world.reconcile();
  assert.equal(summary!.recovered, 450);
  assert.equal(await world.balance(customer), 45_000);
});

test('сбой оператора посреди сверки не теряет операции: следующий запуск доводит дело до конца', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
  await world.settled(topup.id);

  const broken: OperatorClient = { ...world.operator, listPayments: unavailable };
  const failed = await world.reconcile({}, broken);
  assert.equal(failed!.status, 'failed');
  assert.match(failed!.error!, /connection refused/);
  assert.equal(await world.balance(customer), 0);

  assert.equal((await world.reconcile())!.recovered, 1);
  assert.equal(await world.balance(customer), 10_000);
});

test('ответ оператора на создание платежа потерян, но пополнение не теряется', async () => {
  const customer = await world.customer();
  const lossy: OperatorClient = {
    ...world.operator,
    createPayment: async (input) => {
      await world.operator.createPayment(input);
      return unavailable();
    },
  };
  const { topup } = await startTopup(world.shopPool, lossy, {
    customerId: customer,
    amount: 10_000,
    idempotencyKey: randomUUID(),
    simulation: { delivery: 'lost' },
  });
  assert.equal(topup.status, 'created');
  await world.settled(topup.id);
  await world.reconcile();
  assert.equal(await world.status(topup.id), 'succeeded');
  assert.equal(await world.balance(customer), 10_000);
});

test('короткий сбой оператора при создании платежа незаметен покупателю', async () => {
  const customer = await world.customer();
  let calls = 0;
  const flaky: OperatorClient = {
    ...world.operator,
    createPayment: (input) => {
      calls += 1;
      return calls <= 2 ? unavailable() : world.operator.createPayment(input);
    },
  };
  await startTopup(world.shopPool, flaky, { customerId: customer, amount: 10_000, idempotencyKey: randomUUID() });
  assert.equal(calls, 3);
  await waitFor(async () => (await world.balance(customer)) === 10_000);
});

test('пополнение, о котором оператор не знает, закрывается после срока ожидания', async () => {
  const customer = await world.customer();
  const offline: OperatorClient = { ...world.operator, createPayment: unavailable };
  const { topup } = await startTopup(world.shopPool, offline, {
    customerId: customer,
    amount: 10_000,
    idempotencyKey: randomUUID(),
  });
  await world.reconcile();
  assert.equal(await world.status(topup.id), 'created');
  await world.reconcile({ abandonAfterMs: 0 });
  assert.equal(await world.status(topup.id), 'failed');
  assert.equal((await items())[0]!.action, 'abandoned');
});

test('свежий платёж сверка оставляет вебхуку и возвращается к нему позже', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
  const payment = await world.settled(topup.id);

  const early = await world.reconcile({ graceMs: 60_000, overlapMs: 0 });
  assert.equal(early!.recovered, 0);
  const newer = await world.topup(customer, 500);
  await waitFor(async () => (await world.status(newer.id)) === 'succeeded');
  await world.reconcile({ graceMs: 60_000, overlapMs: 0 });
  const state = await world.shopPool.query<{ watermark: Date }>('SELECT watermark FROM reconciliation_state');
  assert.ok(state.rows[0]!.watermark.getTime() <= Date.parse(payment.updated_at));
  assert.equal(await world.balance(customer), 500);

  await world.shopPool.query(`UPDATE operator.payments SET updated_at = updated_at - interval '2 minutes'`);
  const later = await world.reconcile({ graceMs: 60_000, overlapMs: 180_000 });
  assert.equal(later!.recovered, 1);
  assert.equal(await world.balance(customer), 10_500);
});

test('старое открытое пополнение находится, даже если отметка сверки ушла вперёд', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
  await world.settled(topup.id);
  await world.shopPool.query(`UPDATE reconciliation_state SET watermark = now() + interval '1 day'`);
  assert.equal((await world.reconcile())!.recovered, 1);
  assert.equal(await world.balance(customer), 10_000);
});

test('операция оператора без пополнения в магазине видна как неизвестная и записывается один раз', async () => {
  await world.operator.createPayment({
    reference: 'not-ours',
    amount: 500,
    currency: 'USD',
    simulation: { delivery: 'lost' },
  });
  await world.settled('not-ours');
  assert.equal((await world.reconcile())!.issues, 1);
  await world.reconcile();
  assert.deepEqual((await items()).map((item) => item.action), ['unknown']);
});

test('прерванная сверка помечается, а новая запускается', async () => {
  await world.shopPool.query(`INSERT INTO reconciliation_runs (trigger) VALUES ('schedule')`);
  assert.equal((await world.reconcile())!.status, 'completed');
  const runs = await world.shopPool.query('SELECT status FROM reconciliation_runs ORDER BY id');
  assert.deepEqual(runs.rows.map((run) => run.status), ['interrupted', 'completed']);
});
