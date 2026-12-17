import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import type { ShopConfig } from '../shared/config.ts';
import type { Pool } from '../shared/db.ts';
import type { OperatorEvent, Simulation } from '../shared/operatorTypes.ts';
import { verify } from '../shared/signature.ts';
import { storeEvent } from './inbox.ts';
import type { OperatorClient } from './operatorClient.ts';
import { createCustomer, createOrder, payOrder } from './orders.ts';
import { auditBalances, customerOverview, reconciliationOverview } from './queries.ts';
import type { RunSummary, Trigger } from './reconciliation.ts';
import { getTopup, startTopup } from './topups.ts';

export interface ShopDependencies {
  pool: Pool;
  operator: OperatorClient;
  config: Pick<ShopConfig, 'webhookSecret' | 'webhookToleranceMs' | 'demoMode'>;
  onEventStored: () => void;
  runReconciliation: (trigger: Trigger) => Promise<RunSummary | null>;
}

const MAX_WAITING_QUERIES = 500;

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};

function isOperatorEvent(value: unknown): value is OperatorEvent {
  const event = value as Partial<OperatorEvent> | null;
  const payment = event?.data;
  return (
    typeof event?.id === 'string' &&
    typeof event.type === 'string' &&
    typeof payment?.id === 'string' &&
    typeof payment.reference === 'string' &&
    typeof payment.currency === 'string' &&
    Number.isSafeInteger(payment.amount) &&
    ['pending', 'succeeded', 'failed'].includes(payment.status as string)
  );
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

export function buildShop({
  pool,
  operator,
  config,
  onEventStored,
  runReconciliation,
}: ShopDependencies): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });

  app.addHook('onRequest', async (request, reply) => {
    if (request.url !== '/healthz' && pool.waitingCount > MAX_WAITING_QUERIES) {
      return reply.code(503).header('retry-after', '1').send({ error: 'overloaded' });
    }
  });

  app.setErrorHandler((error: FastifyError & { constraint?: string }, _request, reply) => {
    if (error.code === '23503') return reply.code(404).send({ error: 'not_found' });
    if (error.statusCode && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: 'invalid_request', message: error.message });
    }
    console.error('Request failed:', error);
    return reply.code(503).header('retry-after', '1').send({ error: 'temporarily_unavailable' });
  });

  app.register(fastifyStatic, { root: fileURLToPath(new URL('../../public', import.meta.url)) });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async () => {
    await pool.query('SELECT 1');
    return { status: 'ready' };
  });

  app.post<{ Body: { name: string } }>(
    '/api/customers',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (request, reply) => reply.code(201).send(await createCustomer(pool, request.body.name)),
  );

  app.get<{ Params: { id: string } }>(
    '/api/customers/:id',
    { schema: { params: idParams } },
    async (request, reply) => {
      const overview = await customerOverview(pool, request.params.id);
      return overview ?? reply.code(404).send({ error: 'not_found' });
    },
  );

  app.post<{ Params: { id: string }; Body: { title: string; amount: number } }>(
    '/api/customers/:id/orders',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['title', 'amount'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 120 },
            amount: { type: 'integer', minimum: 1, maximum: 100_000_000 },
          },
        },
      },
    },
    async (request, reply) => {
      const order = await createOrder(pool, request.params.id, request.body.title, request.body.amount);
      return reply.code(201).send(order);
    },
  );

  app.post<{
    Params: { id: string };
    Headers: { 'idempotency-key': string };
    Body: { amount: number; simulation?: Partial<Simulation> };
  }>(
    '/api/customers/:id/topups',
    {
      schema: {
        params: idParams,
        headers: {
          type: 'object',
          required: ['idempotency-key'],
          properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 100 } },
        },
        body: {
          type: 'object',
          required: ['amount'],
          properties: {
            amount: { type: 'integer', minimum: 100, maximum: 1_000_000 },
            simulation: {
              type: 'object',
              additionalProperties: false,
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
      const { topup, conflict } = await startTopup(pool, operator, {
        customerId: request.params.id,
        amount: request.body.amount,
        idempotencyKey: request.headers['idempotency-key'],
        simulation: config.demoMode ? request.body.simulation : undefined,
      });
      if (conflict) return reply.code(409).send({ error: 'idempotency_key_reused' });
      return reply.code(202).send(topup);
    },
  );

  app.get<{ Params: { id: string } }>('/api/topups/:id', { schema: { params: idParams } }, async (request, reply) => {
    const topup = await getTopup(pool, request.params.id);
    return topup ?? reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string }; Body: { customerId: string } }>(
    '/api/orders/:id/pay',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['customerId'],
          properties: { customerId: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request, reply) => {
      const payment = await payOrder(pool, request.body.customerId, request.params.id);
      const code = { accepted: 200, already_paid: 200, insufficient_funds: 409, not_found: 404 }[payment.result];
      return reply.code(code).send(payment);
    },
  );

  app.get('/api/reconciliation', async () => reconciliationOverview(pool));
  app.get('/api/audit', async () => auditBalances(pool));

  app.post('/api/reconciliation/runs', async (_request, reply) => {
    const summary = await runReconciliation('manual');
    if (!summary) return reply.code(409).send({ error: 'already_running' });
    return reply.code(summary.status === 'completed' ? 200 : 502).send(summary);
  });

  if (config.demoMode) {
    app.post<{ Params: { id: string } }>(
      '/api/demo/topups/:id/resend-webhook',
      { schema: { params: idParams } },
      async (request, reply) => {
        await operator.resend(request.params.id);
        return reply.code(202).send({ status: 'scheduled' });
      },
    );
  }

  app.register(async (webhooks) => {
    webhooks.removeAllContentTypeParsers();
    webhooks.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    webhooks.post<{ Body: Buffer }>('/webhooks/operator', async (request, reply) => {
      const header = request.headers['operator-signature'];
      const signature = Array.isArray(header) ? undefined : header;
      const body = request.body ?? Buffer.alloc(0);
      if (!verify(config.webhookSecret, body, signature, config.webhookToleranceMs)) {
        return reply.code(401).send({ error: 'invalid_signature' });
      }
      const event = parseJson(body);
      if (!isOperatorEvent(event)) return reply.code(400).send({ error: 'invalid_event' });
      await storeEvent(pool, event);
      onEventStored();
      return { received: true };
    });
  });

  return app;
}
