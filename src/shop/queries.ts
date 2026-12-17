import { snapshot, type Pool } from '../shared/db.ts';

export async function customerOverview(pool: Pool, customerId: string) {
  return snapshot(pool, async (client) => {
    const customer = await client.query('SELECT id, name, balance FROM customers WHERE id = $1', [customerId]);
    if (!customer.rows[0]) return null;
    const orders = await client.query(
      `SELECT id, title, amount, status, paid_at FROM orders
       WHERE customer_id = $1 ORDER BY (status = 'paid'), created_at, title LIMIT 100`,
      [customerId],
    );
    const operations = await client.query(
      `SELECT * FROM (
         (SELECT 'topup' AS kind, t.id, 'Пополнение' AS title, t.amount, t.status, t.failure_reason AS reason,
            t.resolved_by, t.created_at, t.resolved_at, l.amount AS change, l.balance_after, l.id AS ledger_id,
            COALESCE(l.created_at, t.resolved_at, t.created_at) AS occurred_at
          FROM topups t LEFT JOIN ledger_entries l ON l.topup_id = t.id
          WHERE t.customer_id = $1 ORDER BY t.created_at DESC LIMIT 100)
         UNION ALL
         (SELECT 'order', p.id, o.title, p.amount, p.status, p.reason,
            NULL, p.created_at, p.created_at, l.amount, l.balance_after, l.id,
            COALESCE(l.created_at, p.created_at)
          FROM order_payments p JOIN orders o ON o.id = p.order_id
          LEFT JOIN ledger_entries l ON l.order_payment_id = p.id
          WHERE p.customer_id = $1 ORDER BY p.created_at DESC LIMIT 100)
       ) operations
       ORDER BY occurred_at DESC, ledger_id DESC NULLS FIRST
       LIMIT 100`,
      [customerId],
    );
    return { customer: customer.rows[0], orders: orders.rows, operations: operations.rows };
  });
}

export async function reconciliationOverview(pool: Pool) {
  const [runs, items, events, queue] = await Promise.all([
    pool.query('SELECT * FROM reconciliation_runs ORDER BY id DESC LIMIT 15'),
    pool.query(
      `SELECT i.id, i.run_id, i.topup_id, i.operator_payment_id, i.action, COALESCE(i.amount, t.amount) AS amount,
         i.created_at, c.name AS customer, r.trigger,
         e.received_at AS webhook_received_at, e.result AS webhook_result
       FROM reconciliation_items i
       JOIN reconciliation_runs r ON r.id = i.run_id
       LEFT JOIN topups t ON t.id = i.topup_id
       LEFT JOIN customers c ON c.id = t.customer_id
       LEFT JOIN LATERAL (
         SELECT received_at, result FROM webhook_events
         WHERE payload -> 'data' ->> 'id' = i.operator_payment_id
         ORDER BY received_at LIMIT 1
       ) e ON true
       ORDER BY i.id DESC LIMIT 30`,
    ),
    pool.query(
      `SELECT id, type, status, result, deliveries, attempts, last_error, received_at, processed_at,
         (payload -> 'data' ->> 'amount')::bigint AS amount
       FROM webhook_events ORDER BY received_at DESC LIMIT 15`,
    ),
    pool.query(
      `SELECT count(*) FILTER (WHERE status = 'queued') AS queued,
         count(*) FILTER (WHERE status = 'dead') AS dead
       FROM webhook_events WHERE status <> 'processed'`,
    ),
  ]);
  return { runs: runs.rows, items: items.rows, events: events.rows, queue: queue.rows[0] };
}

export async function auditBalances(pool: Pool) {
  const result = await pool.query<{ id: string; balance: number; ledger: number }>(
    `SELECT c.id, c.balance, COALESCE(l.total, 0)::bigint AS ledger
     FROM customers c
     LEFT JOIN (SELECT customer_id, sum(amount) AS total FROM ledger_entries GROUP BY customer_id) l
       ON l.customer_id = c.id
     WHERE c.balance <> COALESCE(l.total, 0)
     LIMIT 100`,
  );
  return { consistent: result.rows.length === 0, differences: result.rows };
}
