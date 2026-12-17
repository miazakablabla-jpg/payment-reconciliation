import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { transaction } from '../src/shared/db.ts';
import { createWorld, waitFor, type World } from './support.ts';

let world: World;
before(async () => {
  world = await createWorld();
});
after(() => world.close());

async function dropConnections(): Promise<void> {
  await world.operatorPool.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid()`,
  );
}

const retry = <T>(work: () => Promise<T>) =>
  waitFor(() => work().then((value) => ({ value }), () => null), 60_000).then(({ value }) => value);

test('обрыв соединения посреди транзакции откатывает её и не роняет процесс', async () => {
  const customer = await world.customer(10_000);
  const interrupted = transaction(world.shopPool, async (client) => {
    await client.query('UPDATE customers SET balance = 0 WHERE id = $1', [customer]);
    await dropConnections();
    await sleep(100);
    await client.query('SELECT 1');
  });
  await assert.rejects(interrupted);
  assert.equal(await retry(() => world.balance(customer)), 10_000);
});

test('после обрыва всех соединений пополнения снова обрабатываются', async () => {
  const customer = await retry(() => world.customer());
  const topups = await Promise.all(Array.from({ length: 30 }, () => world.topup(customer, 100)));
  await dropConnections();
  await waitFor(async () => {
    await world.reconcile().catch(() => null);
    const states = await Promise.all(topups.map((topup) => world.status(topup.id).catch(() => null)));
    return states.every((state) => state === 'succeeded');
  }, 60_000);
  assert.equal(await retry(() => world.balance(customer)), 3_000);
  assert.equal((await world.audit()).consistent, true);
});
