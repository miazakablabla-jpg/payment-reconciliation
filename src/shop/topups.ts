import { setTimeout as sleep } from 'node:timers/promises';
import type { Client, Pool } from '../shared/db.ts';
import type { OperatorPayment, Simulation } from '../shared/operatorTypes.ts';
import type { OperatorClient } from './operatorClient.ts';
import { describeError } from '../shared/errors.ts';

export type TopupStatus = 'created' | 'pending' | 'succeeded' | 'failed' | 'review';
export type Source = 'webhook' | 'reconciliation';
export type ApplyResult = 'credited' | 'failed' | 'mismatch' | 'unknown' | 'unchanged';

export interface Topup {
  id: string;
  customer_id: string;
  amount: number;
  currency: string;
  status: TopupStatus;
  failure_reason: string | null;
  operator_payment_id: string | null;
  resolved_by: Source | null;
  created_at: Date;
  resolved_at: Date | null;
}

const COLUMNS = `id, customer_id, amount, currency, status, failure_reason, operator_payment_id,
  resolved_by, created_at, resolved_at`;

const REGISTER_BUDGET_MS = 4_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isTopupReference(reference: string): boolean {
  return UUID.test(reference);
}

export async function getTopup(pool: Pool, id: string): Promise<Topup | null> {
  const result = await pool.query<Topup>(`SELECT ${COLUMNS} FROM topups WHERE id = $1`, [id]);
  return result.rows[0] ?? null;
}

export async function startTopup(
  pool: Pool,
  operator: OperatorClient,
  input: { customerId: string; amount: number; idempotencyKey: string; simulation?: Partial<Simulation> },
): Promise<{ topup: Topup; conflict: boolean }> {
  const inserted = await pool.query<Topup>(
    `INSERT INTO topups (customer_id, amount, idempotency_key) VALUES ($1, $2, $3)
     ON CONFLICT (customer_id, idempotency_key) DO NOTHING
     RETURNING ${COLUMNS}`,
    [input.customerId, input.amount, input.idempotencyKey],
  );
  let topup = inserted.rows[0];
  if (!topup) {
    const existing = await pool.query<Topup>(
      `SELECT ${COLUMNS} FROM topups WHERE customer_id = $1 AND idempotency_key = $2`,
      [input.customerId, input.idempotencyKey],
    );
    topup = existing.rows[0]!;
    if (topup.amount !== input.amount) return { topup, conflict: true };
    if (topup.status !== 'created') return { topup, conflict: false };
  }

  try {
    const payment = await registerPayment(operator, topup, input.simulation);
    await pool.query(
      `UPDATE topups SET
         operator_payment_id = $2,
         status = CASE WHEN status = 'created' THEN 'pending' ELSE status END
       WHERE id = $1 AND operator_payment_id IS NULL`,
      [topup.id, payment.id],
    );
  } catch (error) {
    console.warn(`Top-up ${topup.id} is left for reconciliation:`, describeError(error));
  }
  return { topup: (await getTopup(pool, topup.id))!, conflict: false };
}

async function registerPayment(
  operator: OperatorClient,
  topup: Topup,
  simulation?: Partial<Simulation>,
): Promise<OperatorPayment> {
  const deadline = Date.now() + REGISTER_BUDGET_MS;
  for (let delay = 250; ; delay *= 2) {
    try {
      return await operator.createPayment({
        reference: topup.id,
        amount: topup.amount,
        currency: topup.currency,
        simulation,
      });
    } catch (error) {
      if (Date.now() + delay > deadline) throw error;
      await sleep(delay);
    }
  }
}

export async function applyOperatorPayment(
  client: Client,
  payment: OperatorPayment,
  source: Source,
): Promise<ApplyResult> {
  if (payment.status === 'pending') return 'unchanged';
  if (!isTopupReference(payment.reference)) return 'unknown';

  const found = await client.query<Topup>(`SELECT ${COLUMNS} FROM topups WHERE id = $1 FOR UPDATE`, [
    payment.reference,
  ]);
  const topup = found.rows[0];
  if (!topup) return 'unknown';
  if (topup.status === 'succeeded') return 'unchanged';

  const mismatch =
    topup.amount !== payment.amount ||
    topup.currency !== payment.currency ||
    (topup.operator_payment_id !== null && topup.operator_payment_id !== payment.id);
  if (mismatch) {
    if (topup.status === 'review') return 'unchanged';
    await client.query(`UPDATE topups SET status = 'review', failure_reason = 'operator_data_mismatch' WHERE id = $1`, [
      topup.id,
    ]);
    return 'mismatch';
  }

  if (payment.status === 'failed') {
    if (topup.status === 'failed') return 'unchanged';
    await client.query(
      `UPDATE topups SET status = 'failed', failure_reason = $2, operator_payment_id = $3,
         resolved_by = $4, resolved_at = clock_timestamp()
       WHERE id = $1`,
      [topup.id, payment.failure_reason ?? 'declined', payment.id, source],
    );
    return 'failed';
  }

  await client.query(
    `UPDATE topups SET status = 'succeeded', failure_reason = NULL, operator_payment_id = $2,
       resolved_by = $3, resolved_at = clock_timestamp()
     WHERE id = $1`,
    [topup.id, payment.id, source],
  );
  const customer = await client.query<{ balance: number }>(
    'UPDATE customers SET balance = balance + $2 WHERE id = $1 RETURNING balance',
    [topup.customer_id, topup.amount],
  );
  await client.query(
    'INSERT INTO ledger_entries (customer_id, amount, balance_after, topup_id) VALUES ($1, $2, $3, $4)',
    [topup.customer_id, topup.amount, customer.rows[0]!.balance, topup.id],
  );
  return 'credited';
}
