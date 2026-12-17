import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { transaction } from '../src/shared/db.ts';
import { createOrder, payOrder } from '../src/shop/orders.ts';
import { createWorld, type World } from './support.ts';

const ROUNDS = 25;

let world: World;
before(async () => {
  world = await createWorld();
});
after(() => world.close());

async function twoOrders() {
  const customer = await world.customer(10_000);
  const first = await createOrder(world.shopPool, customer, 'Первый', 8_000);
  const second = await createOrder(world.shopPool, customer, 'Второй', 8_000);
  return { customer, orders: [first, second] };
}

test(`$100 и два одновременных заказа по $80: принят ровно один, ${ROUNDS} раз подряд`, async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const { customer, orders } = await twoOrders();
    const responses = await Promise.all(
      orders.map((order) =>
        world.shop.inject({ method: 'POST', url: `/api/orders/${order.id}/pay`, payload: { customerId: customer } }),
      ),
    );
    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
    assert.deepEqual(responses.map((response) => response.json().result).sort(), ['accepted', 'insufficient_funds']);
    assert.equal(await world.balance(customer), 2_000);

    const overview = (await world.shop.inject(`/api/customers/${customer}`)).json();
    const payments = overview.operations.filter((operation: { kind: string }) => operation.kind === 'order');
    assert.deepEqual(payments.map((payment: { status: string }) => payment.status).sort(), ['accepted', 'declined']);
  }
});

test('первый запрос, занявший баланс, принимается, а ожидающий второй отклоняется', async () => {
  const { customer, orders } = await twoOrders();
  const blocker = await world.shopPool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM customers WHERE id = $1 FOR UPDATE', [customer]);

  const waiting = async (count: number) => {
    for (;;) {
      const result = await blocker.query<{ waiting: number }>(
        `SELECT count(*) AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE customers%'`,
      );
      if (result.rows[0]!.waiting === count) return;
      await blocker.query('SELECT pg_stat_clear_snapshot(), pg_sleep(0.01)');
    }
  };
  const first = payOrder(world.shopPool, customer, orders[0]!.id);
  await waiting(1);
  const second = payOrder(world.shopPool, customer, orders[1]!.id);
  await waiting(2);
  await blocker.query('COMMIT');
  blocker.release();

  assert.equal((await first).result, 'accepted');
  assert.equal((await second).result, 'insufficient_funds');
  assert.equal(await world.balance(customer), 2_000);
});

test('проверка чувствительна: наивное чтение перед списанием принимает оба заказа', async () => {
  const { customer, orders } = await twoOrders();
  let ready = 0;
  let open = () => {};
  const bothHaveRead = new Promise<void>((resolve) => {
    open = resolve;
  });
  const naivePay = (amount: number) =>
    transaction(world.shopPool, async (client) => {
      const result = await client.query<{ balance: number }>('SELECT balance FROM customers WHERE id = $1', [customer]);
      const balance = result.rows[0]!.balance;
      ready += 1;
      if (ready === 2) open();
      await bothHaveRead;
      if (balance < amount) return 'insufficient_funds';
      await client.query('UPDATE customers SET balance = $2 WHERE id = $1', [customer, balance - amount]);
      return 'accepted';
    });

  const results = await Promise.all(orders.map((order) => naivePay(order.amount)));
  assert.deepEqual(results, ['accepted', 'accepted']);
  assert.equal((await world.audit()).consistent, false);
  await world.shopPool.query('UPDATE customers SET balance = 10000 WHERE id = $1', [customer]);
});

test('двадцать одновременных оплат одного заказа списывают деньги один раз', async () => {
  const { customer, orders } = await twoOrders();
  const results = await Promise.all(
    Array.from({ length: 20 }, () => payOrder(world.shopPool, customer, orders[0]!.id)),
  );
  assert.equal(results.filter(({ result }) => result === 'accepted').length, 1);
  assert.equal(results.filter(({ result }) => result === 'already_paid').length, 19);
  assert.equal(await world.balance(customer), 2_000);
});

test('отклонённый заказ можно оплатить после пополнения', async () => {
  const customer = await world.customer();
  const order = await createOrder(world.shopPool, customer, 'Заказ', 5_000);
  assert.equal((await payOrder(world.shopPool, customer, order.id)).result, 'insufficient_funds');
  await world.topup(customer, 5_000);
  await assert.doesNotReject(async () => {
    while ((await payOrder(world.shopPool, customer, order.id)).result !== 'accepted') {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
  assert.equal(await world.balance(customer), 0);
});

test('чужой заказ оплатить нельзя', async () => {
  const { orders } = await twoOrders();
  const stranger = await world.customer(10_000);
  assert.equal((await payOrder(world.shopPool, stranger, orders[0]!.id)).result, 'not_found');
  assert.equal(await world.balance(stranger), 10_000);
});

test('остатки сходятся с журналом', async () => {
  assert.equal((await world.audit()).consistent, true);
});
