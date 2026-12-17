import { isConnectionFatal, transaction, type Pool } from '../shared/db.ts';
import type { OperatorEvent } from '../shared/operatorTypes.ts';
import { applyOperatorPayment } from './topups.ts';
import { describeError } from '../shared/errors.ts';

const MAX_ATTEMPTS = 8;
const IDLE_POLL_MS = 1_000;

export async function storeEvent(pool: Pool, event: OperatorEvent): Promise<void> {
  await pool.query(
    `INSERT INTO webhook_events (id, type, payload) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET deliveries = webhook_events.deliveries + 1`,
    [event.id, event.type, JSON.stringify(event)],
  );
}

export async function processNextEvent(pool: Pool): Promise<boolean> {
  return transaction(pool, async (client) => {
    const claimed = await client.query<{ id: string; payload: OperatorEvent }>(
      `SELECT id, payload FROM webhook_events
       WHERE status = 'queued' AND next_attempt_at <= now()
       ORDER BY next_attempt_at
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
    );
    const event = claimed.rows[0];
    if (!event) return false;

    await client.query('SAVEPOINT apply');
    try {
      const result = await applyOperatorPayment(client, event.payload.data, 'webhook');
      await client.query(
        `UPDATE webhook_events SET status = 'processed', result = $2, attempts = attempts + 1,
           last_error = NULL, processed_at = clock_timestamp()
         WHERE id = $1`,
        [event.id, result],
      );
    } catch (error) {
      if (isConnectionFatal(error)) throw error;
      await client.query('ROLLBACK TO SAVEPOINT apply');
      await client.query(
        `UPDATE webhook_events SET
           attempts = attempts + 1,
           last_error = $2,
           status = CASE WHEN attempts + 1 >= $3 THEN 'dead' ELSE 'queued' END,
           next_attempt_at = now() + power(2, attempts) * interval '1 second'
         WHERE id = $1`,
        [event.id, describeError(error), MAX_ATTEMPTS],
      );
    }
    return true;
  });
}

export class InboxWorker {
  readonly #pool: Pool;
  readonly #concurrency: number;
  #loops: Promise<void>[] = [];
  #sleepers = new Set<() => void>();
  #stopped = false;

  constructor(pool: Pool, concurrency: number) {
    this.#pool = pool;
    this.#concurrency = concurrency;
  }

  start(): void {
    this.#loops = Array.from({ length: this.#concurrency }, () => this.#loop());
  }

  wake(): void {
    const next = this.#sleepers.values().next().value;
    next?.();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const wake of [...this.#sleepers]) wake();
    await Promise.all(this.#loops);
  }

  async #loop(): Promise<void> {
    while (!this.#stopped) {
      const handled = await processNextEvent(this.#pool).catch((error: Error) => {
        console.error('Inbox worker failed:', describeError(error));
        return false;
      });
      if (!handled && !this.#stopped) await this.#sleep();
    }
  }

  #sleep(): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, IDLE_POLL_MS);
      this.#sleepers.add(wake);
    });
  }
}
