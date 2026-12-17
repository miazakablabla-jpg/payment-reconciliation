import { api, until, type Overview } from './client.ts';

const { data: customer } = await api<{ id: string; name: string }>('/api/customers', {
  name: 'Проверка $100 / 2 × $80',
});
await api(`/api/customers/${customer.id}/topups`, { amount: 10_000 });
const balance = async () => (await api<Overview>(`/api/customers/${customer.id}`)).data.customer.balance;
if (!(await until(async () => (await balance()) === 10_000, 10_000))) throw new Error('Top-up was not credited');
console.log('Доступно: $100.00');

const orders = await Promise.all(
  ['Заказ А', 'Заказ Б'].map(async (title) => {
    const { data } = await api<{ id: string; title: string }>(`/api/customers/${customer.id}/orders`, {
      title,
      amount: 8_000,
    });
    return data;
  }),
);
const responses = await Promise.all(
  orders.map((order) => api<{ result: string }>(`/api/orders/${order.id}/pay`, { customerId: customer.id })),
);
responses.forEach(({ status, data }, index) => {
  console.log(`${orders[index]!.title}, $80.00: HTTP ${status}, ${data.result}`);
});

const left = await balance();
console.log(`Остаток: $${(left / 100).toFixed(2)}`);
const results = responses.map(({ data }) => data.result).sort();
if (left !== 2_000 || results.join() !== 'accepted,insufficient_funds') {
  console.error('ПРОВЕРКА НЕ ПРОЙДЕНА');
  process.exitCode = 1;
} else {
  console.log('ПРОВЕРКА ПРОЙДЕНА: принят ровно один заказ');
}
