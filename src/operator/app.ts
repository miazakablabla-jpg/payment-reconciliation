import { setTimeout as sleep } from 'node:timers/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import type { OperatorConfig } from '../shared/config.ts';
import type { Pool } from '../shared/db.ts';
import type { Simulation } from '../shared/operatorTypes.ts';
import { sign } from '../shared/signature.ts';
import {
  createPayment,
  dueEvents,
  listPayments,
  recordDelivery,
  resendEvents,
  settleDuePayments,
  type DueEvent,
} from './store.ts';
import { describeError } from '../shared/errors.ts';

const BATCH = 100;

interface CreateBody {
  reference: string;
  amount: number;
  currency: string;
  simulation?: Partial<Simulation>;
}

export function buildOperator(pool: Pool, config: OperatorConfig): FastifyInstance {
  const app = Fastify({ logger: false });

  app.addHook('onRequest', async (request, reply) => {
    if (request.url === '/healthz') return;
    if (request.headers.authorization !== `Bearer ${config.apiKey}`) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.post<{ Body: CreateBody }>(
    '/v1/payments',
    {
      schema: {
        body: {
          type: 'object',
          required: ['reference', 'amount', 'currency'],
          properties: {
            reference: { type: 'string', minLength: 1, maxLength: 100 },
            amount: { type: 'integer', minimum: 1 },
            currency: { type: 'string', enum: ['USD'] },
            simulation: {
              type: 'object',
              properties: {
                outcome: { type: 'string', enum: ['succeeded', 'failed'] },
                delivery: { type: 'string', enum: ['normal', 'lost', 'delayed', 'duplicate'] },
                delayMs: { type: 'integer', minimum: 0, maximum: 600_000 },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { simulation, ...input } = request.body;
      const { payment, created } = await createPayment(
        pool,
        input,
        { outcome: 'succeeded', delivery: 'normal', delayMs: 0, ...simulation },
        config.settleAfterMs,
      );
      return reply.code(created ? 201 : 200).send(payment);
    },
  );

  app.get<{ Querystring: { updated_after?: string; cursor?: string; references?: string; limit: number } }>(
    '/v1/payments',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            updated_after: { type: 'string', format: 'date-time' },
            cursor: { type: 'string' },
            references: { type: 'string', maxLength: 5_000 },
            limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      const page = await listPayments(pool, {
        updatedAfter: request.query.updated_after,
        cursor: request.query.cursor,
        references: request.query.references?.split(','),
        limit: request.query.limit,
      });
      return page ?? reply.code(400).send({ error: 'invalid_cursor' });
    },
  );

  app.post<{ Params: { reference: string } }>('/mock/payments/:reference/resend', async (request, reply) => {
    const scheduled = await resendEvents(pool, request.params.reference);
    if (scheduled === 0) return reply.code(404).send({ error: 'no_events' });
    return { scheduled };
  });

  return app;
}

async function send(config: OperatorConfig, event: DueEvent): Promise<string | null> {
  const body = JSON.stringify(event.payload);
  try {
    const response = await fetch(config.webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'operator-signature': sign(config.webhookSecret, body),
      },
      body,
      signal: AbortSignal.timeout(3_000),
    });
    await response.arrayBuffer();
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    return describeError(error);
  }
}

async function deliver(pool: Pool, config: OperatorConfig, event: DueEvent): Promise<void> {
  const copies = event.delivery === 'duplicate' ? 3 : 1;
  const errors = await Promise.all(Array.from({ length: copies }, () => send(config, event)));
  const error = errors.includes(null) ? null : errors[0]!;
  await recordDelivery(pool, event.id, error, config.maxDeliveryAttempts);
}

export function startOperatorWorker(pool: Pool, config: OperatorConfig): () => Promise<void> {
  let stopped = false;

  async function loop(step: () => Promise<number>): Promise<void> {
    while (!stopped) {
      const handled = await step().catch((error: Error) => {
        if (!stopped) console.error('Operator worker step failed:', describeError(error));
        return 0;
      });
      if (handled < BATCH) await sleep(100);
    }
  }

  const loops = [
    loop(() => settleDuePayments(pool, BATCH)),
    loop(async () => {
      const events = await dueEvents(pool, BATCH);
      await Promise.all(events.map((event) => deliver(pool, config, event)));
      return events.length;
    }),
  ];

  return async () => {
    stopped = true;
    await Promise.all(loops);
  };
}
