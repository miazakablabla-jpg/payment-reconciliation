import { randomUUID } from 'node:crypto';
import { transaction, type Pool } from '../shared/db.ts';
import type { OperatorEvent, OperatorPayment, PaymentPage, Simulation } from '../shared/operatorTypes.ts';

interface PaymentRow {
  id: string;
  reference: string;
  amount: number;
  currency: string;
  status: OperatorPayment['status'];
  failure_reason: string | null;
  outcome: string;
  delivery: string;
  delay_ms: number;
  created_at: Date;
  updated_at: Date;
}

function present(row: PaymentRow): OperatorPayment {
  return {
    id: row.id,
    reference: row.reference,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    failure_reason: row.failure_reason,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function encodeCursor(row: PaymentRow): string {
  return Buffer.from(JSON.stringify([row.updated_at.toISOString(), row.id])).toString('base64url');
}

function decodeCursor(cursor: string): [string, string] | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || typeof value[0] !== 'string' || typeof value[1] !== 'string') return null;
    if (Number.isNaN(Date.parse(value[0]))) return null;
    return [value[0], value[1]];
  } catch {
    return null;
  }
}

export async function createPayment(
  pool: Pool,
  input: { reference: string; amount: number; currency: string },
  simulation: Simulation,
  settleAfterMs: number,
): Promise<{ payment: OperatorPayment; created: boolean }> {
  const inserted = await pool.query<PaymentRow>(
    `INSERT INTO payments (id, reference, amount, currency, outcome, delivery, delay_ms, settle_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + $8 * interval '1 millisecond')
     ON CONFLICT (reference) DO NOTHING
     RETURNING *`,
    [
      `pay_${randomUUID()}`,
      input.reference,
      input.amount,
      input.currency,
      simulation.outcome,
      simulation.delivery,
      simulation.delayMs,
      settleAfterMs,
    ],
  );
  if (inserted.rows[0]) return { payment: present(inserted.rows[0]), created: true };
  const existing = await pool.query<PaymentRow>('SELECT * FROM payments WHERE reference = $1', [input.reference]);
  return { payment: present(existing.rows[0]!), created: false };
}

export async function listPayments(
  pool: Pool,
  query: { updatedAfter?: string; cursor?: string; references?: string[]; limit: number },
): Promise<PaymentPage | null> {
  if (query.references) {
    const found = await pool.query<PaymentRow>('SELECT * FROM payments WHERE reference = ANY($1::text[])', [
      query.references,
    ]);
    return { data: found.rows.map(present), next_cursor: null };
  }
  const position = query.cursor ? decodeCursor(query.cursor) : [query.updatedAfter ?? '1970-01-01T00:00:00Z', ''];
  if (!position) return null;
  const result = await pool.query<PaymentRow>(
    `SELECT * FROM payments
     WHERE (updated_at, id) > ($1::timestamptz, $2)
     ORDER BY updated_at, id
     LIMIT $3`,
    [position[0], position[1], query.limit + 1],
  );
  const page = result.rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    data: page.map(present),
    next_cursor: last && result.rows.length > query.limit ? encodeCursor(last) : null,
  };
}

export async function settleDuePayments(pool: Pool, limit: number): Promise<number> {
  return transaction(pool, async (client) => {
    const settled = await client.query<PaymentRow>(
      `UPDATE payments SET
         status = outcome,
         failure_reason = CASE WHEN outcome = 'failed' THEN 'card_declined' END,
         updated_at = clock_timestamp()
       WHERE id IN (
         SELECT id FROM payments
         WHERE status = 'pending' AND settle_at <= now()
         ORDER BY settle_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [limit],
    );
    if (settled.rows.length === 0) return 0;
    const events = settled.rows.map((row) => {
      const payload: OperatorEvent = {
        id: `evt_${randomUUID()}`,
        type: row.status === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
        created_at: row.updated_at.toISOString(),
        data: present(row),
      };
      return {
        id: payload.id,
        payment_id: row.id,
        payload,
        status: row.delivery === 'lost' ? 'lost' : 'scheduled',
        delay_ms: row.delivery === 'delayed' ? row.delay_ms : 0,
      };
    });
    await client.query(
      `INSERT INTO events (id, payment_id, payload, status, next_attempt_at)
       SELECT id, payment_id, payload, status, now() + delay_ms * interval '1 millisecond'
       FROM jsonb_to_recordset($1::jsonb)
         AS e(id text, payment_id text, payload jsonb, status text, delay_ms integer)`,
      [JSON.stringify(events)],
    );
    return settled.rows.length;
  });
}

export interface DueEvent {
  id: string;
  payload: OperatorEvent;
  attempts: number;
  delivery: string;
}

export async function dueEvents(pool: Pool, limit: number): Promise<DueEvent[]> {
  const result = await pool.query<DueEvent>(
    `SELECT e.id, e.payload, e.attempts, p.delivery
     FROM events e JOIN payments p ON p.id = e.payment_id
     WHERE e.status = 'scheduled' AND e.next_attempt_at <= now()
     ORDER BY e.next_attempt_at
     LIMIT $1`,
    [limit],
  );
  return result.rows;
}

export async function recordDelivery(pool: Pool, eventId: string, error: string | null, maxAttempts: number) {
  await pool.query(
    `UPDATE events SET
       attempts = attempts + 1,
       last_error = $2,
       status = CASE
         WHEN $2::text IS NULL THEN 'delivered'
         WHEN attempts + 1 >= $3 THEN 'exhausted'
         ELSE 'scheduled'
       END,
       next_attempt_at = now() + power(2, attempts) * interval '1 second'
     WHERE id = $1`,
    [eventId, error, maxAttempts],
  );
}

export async function resendEvents(pool: Pool, reference: string): Promise<number> {
  const result = await pool.query(
    `UPDATE events SET status = 'scheduled', attempts = 0, next_attempt_at = now()
     WHERE payment_id = (SELECT id FROM payments WHERE reference = $1)`,
    [reference],
  );
  return result.rowCount ?? 0;
}
