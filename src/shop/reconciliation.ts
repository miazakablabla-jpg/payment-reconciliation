import { transaction, type Pool } from '../shared/db.ts';
import type { OperatorPayment } from '../shared/operatorTypes.ts';
import type { OperatorClient } from './operatorClient.ts';
import { applyOperatorPayment, isTopupReference, type ApplyResult } from './topups.ts';
import { describeError } from '../shared/errors.ts';

export type Trigger = 'startup' | 'schedule' | 'manual';

export interface ReconcileOptions {
  graceMs: number;
  overlapMs: number;
  abandonAfterMs: number;
}

export interface RunSummary {
  id: number;
  status: 'completed' | 'failed';
  checked: number;
  recovered: number;
  issues: number;
  error: string | null;
}

const LOCK_NAME = 'shop:reconciliation';
const PAGE_SIZE = 200;
const LOOKUP_SIZE = 100;
const MAX_LOOKUPS = 20;
const APPLY_CONCURRENCY = 8;

interface Counters {
  checked: number;
  recovered: number;
  issues: number;
}

export async function reconcile(
  pool: Pool,
  operator: OperatorClient,
  trigger: Trigger,
  options: ReconcileOptions,
): Promise<RunSummary | null> {
  const lock = await pool.connect();
  let lockLost: Error | undefined;
  const onLockError = (error: Error) => {
    lockLost = error;
  };
  lock.on('error', onLockError);
  try {
    const acquired = await lock.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [
      LOCK_NAME,
    ]);
    if (!acquired.rows[0]!.locked) return null;
    try {
      return await run(pool, operator, trigger, options);
    } finally {
      await lock.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_NAME]).catch((error: Error) => {
        lockLost = error;
      });
    }
  } finally {
    lock.off('error', onLockError);
    lock.release(lockLost);
  }
}

async function run(
  pool: Pool,
  operator: OperatorClient,
  trigger: Trigger,
  options: ReconcileOptions,
): Promise<RunSummary> {
  await pool.query(
    `UPDATE reconciliation_runs SET status = 'interrupted', finished_at = now() WHERE status = 'running'`,
  );
  const started = await pool.query<{ id: number }>(
    'INSERT INTO reconciliation_runs (trigger) VALUES ($1) RETURNING id',
    [trigger],
  );
  const runId = started.rows[0]!.id;
  const counters: Counters = { checked: 0, recovered: 0, issues: 0 };
  let error: string | null = null;

  try {
    await scanRecentPayments(pool, operator, runId, options, counters);
    await checkOpenTopups(pool, operator, runId, options, counters);
  } catch (cause) {
    error = describeError(cause);
  }

  const status = error === null ? 'completed' : 'failed';
  await pool.query(
    `UPDATE reconciliation_runs
     SET status = $2, checked = $3, recovered = $4, issues = $5, error = $6, finished_at = now()
     WHERE id = $1`,
    [runId, status, counters.checked, counters.recovered, counters.issues, error],
  );
  return { id: runId, status, ...counters, error };
}

function isTooFresh(payment: OperatorPayment, graceMs: number): boolean {
  return Date.now() - Date.parse(payment.updated_at) < graceMs;
}

async function scanRecentPayments(
  pool: Pool,
  operator: OperatorClient,
  runId: number,
  options: ReconcileOptions,
  counters: Counters,
): Promise<void> {
  const state = await pool.query<{ watermark: Date }>('SELECT watermark FROM reconciliation_state');
  const previous = state.rows[0]!.watermark.getTime();
  const updatedAfter = new Date(Math.max(0, previous - options.overlapMs)).toISOString();
  let seenUntil = previous;
  let heldFrom = Number.POSITIVE_INFINITY;
  let cursor: string | undefined;

  do {
    const page = await operator.listPayments({ updatedAfter, cursor, limit: PAGE_SIZE });
    counters.checked += page.data.length;
    const unresolved = await selectUnresolved(pool, page.data);
    const ready: OperatorPayment[] = [];
    for (const payment of unresolved) {
      if (isTooFresh(payment, options.graceMs)) heldFrom = Math.min(heldFrom, Date.parse(payment.updated_at));
      else ready.push(payment);
    }
    await applyAll(pool, runId, ready, counters);
    const last = page.data.at(-1);
    if (last) seenUntil = Math.max(seenUntil, Date.parse(last.updated_at));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);

  await pool.query('UPDATE reconciliation_state SET watermark = GREATEST(watermark, $1)', [
    new Date(Math.min(seenUntil, heldFrom)),
  ]);
}

async function selectUnresolved(pool: Pool, payments: OperatorPayment[]): Promise<OperatorPayment[]> {
  const finished = payments.filter((payment) => payment.status !== 'pending');
  const references = finished.map((payment) => payment.reference).filter(isTopupReference);
  const local = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM topups WHERE id = ANY($1::uuid[])',
    [references],
  );
  const statuses = new Map(local.rows.map((row) => [row.id, row.status]));
  return finished.filter((payment) => {
    const status = statuses.get(payment.reference);
    return status !== 'succeeded' && status !== payment.status;
  });
}

async function applyAll(
  pool: Pool,
  runId: number,
  payments: OperatorPayment[],
  counters: Counters,
): Promise<void> {
  const queue = [...payments];
  const workers = Array.from({ length: Math.min(APPLY_CONCURRENCY, queue.length) }, async () => {
    for (let payment = queue.shift(); payment; payment = queue.shift()) {
      const result = await recover(pool, runId, payment);
      if (result === 'credited' || result === 'failed') counters.recovered += 1;
      if (result === 'mismatch' || result === 'unknown') counters.issues += 1;
    }
  });
  const outcomes = await Promise.allSettled(workers);
  const failure = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
}

async function recover(pool: Pool, runId: number, payment: OperatorPayment): Promise<ApplyResult> {
  return transaction(pool, async (client) => {
    const result = await applyOperatorPayment(client, payment, 'reconciliation');
    if (result === 'unchanged') return result;
    await client.query(
      `INSERT INTO reconciliation_items (run_id, topup_id, operator_payment_id, subject, action, amount)
       VALUES ($1, $2, $3, $3, $4, $5)
       ON CONFLICT (subject, action) DO NOTHING`,
      [runId, result === 'unknown' ? null : payment.reference, payment.id, result, payment.amount],
    );
    return result;
  });
}

async function checkOpenTopups(
  pool: Pool,
  operator: OperatorClient,
  runId: number,
  options: ReconcileOptions,
  counters: Counters,
): Promise<void> {
  for (let lookup = 0; lookup < MAX_LOOKUPS; lookup += 1) {
    const open = await pool.query<{ id: string; abandoned: boolean }>(
      `SELECT id, status = 'created' AND created_at < now() - $1 * interval '1 millisecond' AS abandoned
       FROM topups
       WHERE status IN ('created', 'pending')
         AND created_at < now() - $2 * interval '1 millisecond'
         AND (last_checked_at IS NULL OR last_checked_at < (SELECT started_at FROM reconciliation_runs WHERE id = $3))
       ORDER BY last_checked_at NULLS FIRST, created_at
       LIMIT $4`,
      [options.abandonAfterMs, options.graceMs, runId, LOOKUP_SIZE],
    );
    if (open.rows.length === 0) return;

    const payments = await operator.findByReferences(open.rows.map((topup) => topup.id));
    const known = new Set(payments.map((payment) => payment.reference));
    counters.checked += payments.length;
    await applyAll(
      pool,
      runId,
      payments.filter((payment) => payment.status !== 'pending' && !isTooFresh(payment, options.graceMs)),
      counters,
    );
    for (const topup of open.rows) {
      if (topup.abandoned && !known.has(topup.id) && (await abandon(pool, runId, topup.id))) counters.issues += 1;
    }
    await pool.query('UPDATE topups SET last_checked_at = clock_timestamp() WHERE id = ANY($1::uuid[])', [
      open.rows.map((topup) => topup.id),
    ]);
  }
}

async function abandon(pool: Pool, runId: number, topupId: string): Promise<boolean> {
  return transaction(pool, async (client) => {
    const closed = await client.query(
      `UPDATE topups SET status = 'failed', failure_reason = 'not_registered_at_operator',
         resolved_by = 'reconciliation', resolved_at = clock_timestamp()
       WHERE id = $1 AND status = 'created'`,
      [topupId],
    );
    if (closed.rowCount === 0) return false;
    await client.query(
      `INSERT INTO reconciliation_items (run_id, topup_id, subject, action)
       VALUES ($1, $2::uuid, $2::uuid::text, 'abandoned')
       ON CONFLICT (subject, action) DO NOTHING`,
      [runId, topupId],
    );
    return true;
  });
}

export function scheduleReconciliation(
  runOnce: (trigger: Trigger) => Promise<unknown>,
  intervalMs: number,
): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();

  const tick = (trigger: Trigger) => {
    current = runOnce(trigger)
      .catch((error: Error) => console.error('Reconciliation could not run:', describeError(error)))
      .then(() => {
        if (!stopped) timer = setTimeout(() => tick('schedule'), intervalMs);
      });
  };
  tick('startup');

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await current;
  };
}
