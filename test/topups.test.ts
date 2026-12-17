import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sign } from '../src/shared/signature.ts';
import { storeEvent } from '../src/shop/inbox.ts';
import { getTopup } from '../src/shop/topups.ts';
import { createWorld, eventFor, eventResult, SECRET, waitFor, type World } from './support.ts';

let world: World;
before(async () => {
  world = await createWorld();
});
after(() => world.close());

test('обычный вебхук зачисляет пополнение без сверки', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000);
  await waitFor(async () => (await world.status(topup.id)) === 'succeeded');

  assert.equal(await world.balance(customer), 10_000);
  assert.equal((await getTopup(world.shopPool, topup.id))!.resolved_by, 'webhook');
  const runs = await world.shopPool.query('SELECT 1 FROM reconciliation_runs');
  assert.equal(runs.rowCount, 0);
});

test('отказ банка не меняет остаток', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { outcome: 'failed' });
  await waitFor(async () => (await world.status(topup.id)) === 'failed');
  assert.equal(await world.balance(customer), 0);
});

test('один вебхук, доставленный три раза параллельно, зачисляется один раз', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'duplicate' });
  await waitFor(async () => {
    const result = await world.shopPool.query(
      `SELECT 1 FROM webhook_events WHERE payload -> 'data' ->> 'reference' = $1 AND deliveries = 3 AND status = 'processed'`,
      [topup.id],
    );
    return result.rowCount === 1;
  });
  assert.equal(await world.balance(customer), 10_000);
});

test('разные события об одном платеже зачисляются один раз', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
  const payment = await world.settled(topup.id);
  const events = Array.from({ length: 20 }, () => eventFor(payment));
  await Promise.all(events.map((event) => world.sendWebhook(event)));
  const results = await Promise.all(events.map((event) => eventResult(world.shopPool, event.id)));

  assert.equal(results.filter((result) => result === 'credited').length, 1);
  assert.equal(results.filter((result) => result === 'unchanged').length, 19);
  assert.equal(await world.balance(customer), 10_000);
});

test('повтор запроса с тем же ключом не создаёт второе пополнение', async () => {
  const customer = await world.customer();
  const send = (amount: number) =>
    world.shop.inject({
      method: 'POST',
      url: `/api/customers/${customer}/topups`,
      headers: { 'idempotency-key': 'same-key' },
      payload: { amount },
    });
  const responses = await Promise.all([send(5_000), send(5_000), send(5_000)]);
  assert.equal(new Set(responses.map((response) => response.json().id)).size, 1);
  await waitFor(async () => (await world.balance(customer)) === 5_000);
  assert.equal((await send(7_000)).statusCode, 409);
});

test('вебхук с неверной или устаревшей подписью отклоняется', async () => {
  const payload = JSON.stringify({ id: 'evt_forged' });
  const send = (signature?: string) =>
    world.shop.inject({
      method: 'POST',
      url: '/webhooks/operator',
      headers: { 'content-type': 'application/json', ...(signature ? { 'operator-signature': signature } : {}) },
      payload,
    });
  assert.equal((await send()).statusCode, 401);
  assert.equal((await send(sign('other-secret', payload))).statusCode, 401);
  assert.equal((await send(sign(SECRET, payload, Date.now() - 3_600_000))).statusCode, 401);
  assert.equal((await send(sign(SECRET, payload))).statusCode, 400);
});

test('магазин не подтверждает вебхук, пока не сохранил его', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
  const event = eventFor(await world.settled(topup.id));

  await world.shopPool.query('ALTER TABLE webhook_events RENAME TO webhook_events_offline');
  assert.equal(await world.sendWebhook(event), 503);
  await world.shopPool.query('ALTER TABLE webhook_events_offline RENAME TO webhook_events');

  assert.equal(await world.sendWebhook(event), 200);
  assert.equal(await eventResult(world.shopPool, event.id), 'credited');
  assert.equal(await world.balance(customer), 10_000);
});

test('вебхук с другой суммой не зачисляется и уходит на проверку', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000, { delivery: 'lost' });
  const payment = await world.settled(topup.id);
  const event = eventFor({ ...payment, amount: 99_900 });
  await world.sendWebhook(event);

  assert.equal(await eventResult(world.shopPool, event.id), 'mismatch');
  assert.equal(await world.status(topup.id), 'review');
  assert.equal(await world.balance(customer), 0);
});

test('поздний отказ не отменяет подтверждённое пополнение', async () => {
  const customer = await world.customer();
  const topup = await world.topup(customer, 10_000);
  const payment = await world.settled(topup.id);
  await waitFor(async () => (await world.status(topup.id)) === 'succeeded');
  const event = eventFor({ ...payment, status: 'failed' });
  await world.sendWebhook(event);

  assert.equal(await eventResult(world.shopPool, event.id), 'unchanged');
  assert.equal(await world.balance(customer), 10_000);
});

test('событие, которое не удалось обработать, повторяется и не блокирует очередь', async () => {
  const customer = await world.customer();
  const broken = await world.topup(customer, 10_000, { delivery: 'lost' });
  const payment = await world.settled(broken.id);
  await world.shopPool.query(`
    CREATE FUNCTION reject_credit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'ledger is unavailable'; END $$`);
  await world.shopPool.query(
    'CREATE TRIGGER reject_credit BEFORE INSERT ON ledger_entries FOR EACH ROW WHEN (NEW.amount = 10000) EXECUTE FUNCTION reject_credit()',
  );
  const event = eventFor(payment);
  await storeEvent(world.shopPool, event);
  await waitFor(async () => {
    const result = await world.shopPool.query('SELECT 1 FROM webhook_events WHERE id = $1 AND attempts > 0', [event.id]);
    return result.rowCount === 1;
  });
  assert.equal(await world.balance(customer), 0);

  const other = await world.customer(2_000);
  assert.equal(await world.balance(other), 2_000);

  await world.shopPool.query('DROP TRIGGER reject_credit ON ledger_entries');
  assert.equal(await eventResult(world.shopPool, event.id), 'credited');
  assert.equal(await world.balance(customer), 10_000);
});

test('неизвестный покупатель и неверная сумма дают понятные ошибки', async () => {
  const send = (customer: string, amount: number) =>
    world.shop.inject({
      method: 'POST',
      url: `/api/customers/${customer}/topups`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { amount },
    });
  assert.equal((await send(randomUUID(), 1_000)).statusCode, 404);
  assert.equal((await send(await world.customer(), -5)).statusCode, 400);
  assert.equal((await send(await world.customer(), 10.5)).statusCode, 400);
});

test('остаток и история на странице всегда из одного момента времени', async () => {
  const customer = await world.customer();
  const topups = Promise.all(Array.from({ length: 80 }, () => world.topup(customer, 100)));
  let balance = 0;
  while (balance < 8_000) {
    const overview = (await world.shop.inject(`/api/customers/${customer}`)).json();
    const changes = overview.operations.map((operation: { change: number | null }) => operation.change ?? 0);
    balance = overview.customer.balance;
    assert.equal(balance, changes.reduce((sum: number, change: number) => sum + change, 0));
  }
  await topups;
  const { operations } = (await world.shop.inject(`/api/customers/${customer}`)).json();
  assert.deepEqual(
    operations.map((operation: { balance_after: number }) => operation.balance_after),
    Array.from({ length: 80 }, (_, index) => 8_000 - index * 100),
  );
});

test('остатки сходятся с журналом', async () => {
  assert.equal((await world.audit()).consistent, true);
});
