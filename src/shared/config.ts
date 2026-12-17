function text(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

function integer(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

export interface ShopConfig {
  port: number;
  databaseUrl: string;
  poolSize: number;
  operatorUrl: string;
  operatorApiKey: string;
  webhookSecret: string;
  webhookToleranceMs: number;
  inboxConcurrency: number;
  reconcileIntervalMs: number;
  reconcileGraceMs: number;
  reconcileOverlapMs: number;
  abandonAfterMs: number;
  demoMode: boolean;
}

export interface OperatorConfig {
  port: number;
  databaseUrl: string;
  apiKey: string;
  webhookUrl: string;
  webhookSecret: string;
  settleAfterMs: number;
  maxDeliveryAttempts: number;
}

const defaultDatabaseUrl = 'postgres://postgres:postgres@localhost:54329/payments';

export function shopConfig(): ShopConfig {
  return {
    port: integer('SHOP_PORT', 3000),
    databaseUrl: text('DATABASE_URL', defaultDatabaseUrl),
    poolSize: integer('SHOP_POOL_SIZE', 20),
    operatorUrl: text('OPERATOR_URL', 'http://localhost:4000'),
    operatorApiKey: text('OPERATOR_API_KEY', 'demo-api-key'),
    webhookSecret: text('WEBHOOK_SECRET', 'demo-webhook-secret'),
    webhookToleranceMs: integer('WEBHOOK_TOLERANCE_MS', 5 * 60_000),
    inboxConcurrency: integer('INBOX_CONCURRENCY', 8),
    reconcileIntervalMs: integer('RECONCILE_INTERVAL_MS', 30_000),
    reconcileGraceMs: integer('RECONCILE_GRACE_MS', 10_000),
    reconcileOverlapMs: integer('RECONCILE_OVERLAP_MS', 60_000),
    abandonAfterMs: integer('ABANDON_AFTER_MS', 120_000),
    demoMode: text('DEMO_MODE', 'true') === 'true',
  };
}

export function operatorConfig(): OperatorConfig {
  return {
    port: integer('OPERATOR_PORT', 4000),
    databaseUrl: text('OPERATOR_DATABASE_URL', text('DATABASE_URL', defaultDatabaseUrl)),
    apiKey: text('OPERATOR_API_KEY', 'demo-api-key'),
    webhookUrl: text('WEBHOOK_URL', 'http://localhost:3000/webhooks/operator'),
    webhookSecret: text('WEBHOOK_SECRET', 'demo-webhook-secret'),
    settleAfterMs: integer('SETTLE_AFTER_MS', 800),
    maxDeliveryAttempts: integer('MAX_DELIVERY_ATTEMPTS', 3),
  };
}
