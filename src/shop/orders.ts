import { transaction, type Pool } from '../shared/db.ts';

export interface Order {
  id: string;
  customer_id: string;
  title: string;
  amount: number;
  status: 'new' | 'paid';
  created_at: Date;
  paid_at: Date | null;
}

export type PaymentResult =
  | { result: 'accepted'; order: Order; balance: number }
  | { result: 'already_paid'; order: Order; balance: number }
  | { result: 'insufficient_funds'; order: Order; balance: number }
  | { result: 'not_found' };

const CATALOG: [string, number][] = [
  ['Наушники', 8_000],
  ['Механическая клавиатура', 8_000],
  ['Настольная лампа', 4_500],
  ['Книга о PostgreSQL', 2_500],
];

export async function createCustomer(pool: Pool, name: string): Promise<{ id: string; name: string; balance: number }> {
  return transaction(pool, async (client) => {
    const result = await client.query<{ id: string; name: string; balance: number }>(
      'INSERT INTO customers (name) VALUES ($1) RETURNING id, name, balance',
      [name],
    );
    const customer = result.rows[0]!;
    await client.query(
      `INSERT INTO orders (customer_id, title, amount)
       SELECT $1, title, amount FROM unnest($2::text[], $3::bigint[]) AS catalog(title, amount)`,
      [customer.id, CATALOG.map(([title]) => title), CATALOG.map(([, amount]) => amount)],
    );
    return customer;
  });
}

export async function createOrder(pool: Pool, customerId: string, title: string, amount: number): Promise<Order> {
  const result = await pool.query<Order>(
    'INSERT INTO orders (customer_id, title, amount) VALUES ($1, $2, $3) RETURNING *',
    [customerId, title, amount],
  );
  return result.rows[0]!;
}

export async function payOrder(pool: Pool, customerId: string, orderId: string): Promise<PaymentResult> {
  return transaction(pool, async (client) => {
    const found = await client.query<Order>('SELECT * FROM orders WHERE id = $1 AND customer_id = $2 FOR UPDATE', [
      orderId,
      customerId,
    ]);
    const order = found.rows[0];
    if (!order) return { result: 'not_found' };

    const currentBalance = async () => {
      const customer = await client.query<{ balance: number }>('SELECT balance FROM customers WHERE id = $1', [
        customerId,
      ]);
      return customer.rows[0]!.balance;
    };
    if (order.status === 'paid') return { result: 'already_paid', order, balance: await currentBalance() };

    const charged = await client.query<{ balance: number }>(
      'UPDATE customers SET balance = balance - $2 WHERE id = $1 AND balance >= $2 RETURNING balance',
      [customerId, order.amount],
    );
    const balance = charged.rows[0]?.balance;
    if (balance === undefined) {
      await client.query(
        `INSERT INTO order_payments (order_id, customer_id, amount, status, reason)
         VALUES ($1, $2, $3, 'declined', 'insufficient_funds')`,
        [order.id, customerId, order.amount],
      );
      return { result: 'insufficient_funds', order, balance: await currentBalance() };
    }

    const paid = await client.query<Order>(
      `UPDATE orders SET status = 'paid', paid_at = clock_timestamp() WHERE id = $1 RETURNING *`,
      [order.id],
    );
    const payment = await client.query<{ id: string }>(
      `INSERT INTO order_payments (order_id, customer_id, amount, status)
       VALUES ($1, $2, $3, 'accepted') RETURNING id`,
      [order.id, customerId, order.amount],
    );
    await client.query(
      'INSERT INTO ledger_entries (customer_id, amount, balance_after, order_payment_id) VALUES ($1, $2, $3, $4)',
      [customerId, -order.amount, balance, payment.rows[0]!.id],
    );
    return { result: 'accepted', order: paid.rows[0]!, balance };
  });
}
