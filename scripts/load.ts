import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { api, until, type Overview } from './client.ts';

const CUSTOMERS = Number(process.env.LOAD_CUSTOMERS ?? 50);
const TOPUPS = Number(process.env.LOAD_TOPUPS ?? 3_000);
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 200);
const QUIET_REQUESTS = 20;
const AMOUNT = 1_000;
const ORDER_AMOUNT = 700;
const DELIVERIES = ['normal', 'normal', 'normal', 'normal', 'normal', 'normal', 'normal', 'duplicate', 'lost', 'lost'];

const latencies: number[] = [];
let retried = 0;

async function request<T>(path: string, body: unknown): Promise<T> {
  const key = randomUUID();
  for (let attempt = 1; ; attempt += 1) {
    const startedAt = performance.now();
    const response = await api<T>(path, body, key).catch(() => null);
    latencies.push(performance.now() - startedAt);
    if (response && response.status < 400) return response.data;
    if (response?.status === 409) return response.data;
    if (attempt === 10) throw new Error(`${path} failed after ${attempt} attempts, HTTP ${response?.status}`);
    retried += 1;
    await sleep(100 * attempt);
  }
}

async function parallel(count: number, concurrency: number, work: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < count) await work(next++);
    }),
  );
}

function report(title: string, count: number, elapsedMs: number): void {
  const sorted = latencies.splice(0).sort((a, b) => a - b);
  const percentile = (share: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!.toFixed(0);
  console.log(
    `${title}: ${count} запросов за ${(elapsedMs / 1000).toFixed(1)} с, ${(count / (elapsedMs / 1000)).toFixed(0)}/с, ` +
      `p50 ${percentile(0.5)} мс, p95 ${percentile(0.95)} мс, p99 ${percentile(0.99)} мс, повторов ${retried}`,
  );
  retried = 0;
}

const customers: string[] = [];
await parallel(CUSTOMERS, 10, async (index) => {
  customers.push((await request<{ id: string }>('/api/customers', { name: `Нагрузка ${index + 1}` })).id);
});
latencies.splice(0);

async function topup(index: number): Promise<void> {
  await request(`/api/customers/${customers[index % CUSTOMERS]}/topups`, {
    amount: AMOUNT,
    simulation: { delivery: DELIVERIES[Math.floor(index / CUSTOMERS) % DELIVERIES.length] },
  });
}

async function total(): Promise<number> {
  const balances = await Promise.all(
    customers.map(async (id) => (await api<Overview>(`/api/customers/${id}`)).data.customer.balance),
  );
  return balances.reduce((sum, balance) => sum + balance, 0);
}

async function queueIsEmpty(): Promise<boolean> {
  return (await api<{ queue: { queued: number } }>('/api/reconciliation')).data.queue.queued === 0;
}

let startedAt = performance.now();
for (let index = 0; index < QUIET_REQUESTS; index += 1) {
  await topup(index);
  await sleep(100);
}
report('Спокойный поток пополнений', QUIET_REQUESTS, performance.now() - startedAt);

startedAt = performance.now();
await parallel(TOPUPS, CONCURRENCY, topup);
report('Всплеск пополнений', TOPUPS, performance.now() - startedAt);
await sleep(1_500);
await until(queueIsEmpty, 60_000);

const expected = (TOPUPS + QUIET_REQUESTS) * AMOUNT;
const beforeReconciliation = await total();
startedAt = performance.now();
await until(async () => {
  await api('/api/reconciliation/runs', {});
  return (await total()) === expected;
}, 60_000);
const credited = await total();
console.log(
  `Зачислено до ручной сверки ${beforeReconciliation / AMOUNT} из ${expected / AMOUNT}, ` +
    `после неё ${credited / AMOUNT}, сверка заняла ${((performance.now() - startedAt) / 1000).toFixed(1)} с`,
);

const orders: { id: string; customerId: string }[] = [];
await parallel(Math.ceil(expected / ORDER_AMOUNT) + CUSTOMERS * 4, 50, async (index) => {
  const customerId = customers[index % CUSTOMERS]!;
  const order = await request<{ id: string }>(`/api/customers/${customerId}/orders`, {
    title: 'Нагрузка',
    amount: ORDER_AMOUNT,
  });
  orders.push({ id: order.id, customerId });
});
latencies.splice(0);

let accepted = 0;
let declined = 0;
startedAt = performance.now();
await parallel(orders.length, CONCURRENCY, async (index) => {
  const { id, customerId } = orders[index]!;
  const { result } = await request<{ result: string }>(`/api/orders/${id}/pay`, { customerId });
  if (result === 'insufficient_funds') declined += 1;
  else accepted += 1;
});
report('Всплеск оплат', orders.length, performance.now() - startedAt);

const left = await total();
const { consistent } = (await api<{ consistent: boolean }>('/api/audit')).data;
console.log(`Оплат принято ${accepted}, отклонено ${declined}, остаток $${(left / 100).toFixed(2)}`);
const ok = credited === expected && left === expected - accepted * ORDER_AMOUNT && consistent;
console.log(ok ? 'ИТОГ: все суммы сошлись' : 'ИТОГ: СУММЫ НЕ СОШЛИСЬ');
process.exitCode = ok ? 0 : 1;
