CREATE TABLE IF NOT EXISTS customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS topups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers (id),
  idempotency_key text NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'USD',
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'pending', 'succeeded', 'failed', 'review')),
  failure_reason text,
  operator_payment_id text UNIQUE,
  resolved_by text CHECK (resolved_by IN ('webhook', 'reconciliation')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  last_checked_at timestamptz,
  UNIQUE (customer_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS topups_customer_idx ON topups (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS topups_open_idx ON topups (last_checked_at NULLS FIRST, created_at)
  WHERE status IN ('created', 'pending');

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers (id),
  title text NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'paid')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);

CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at);

CREATE TABLE IF NOT EXISTS order_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders (id),
  customer_id uuid NOT NULL REFERENCES customers (id),
  amount bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('accepted', 'declined')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS order_payments_customer_idx ON order_payments (customer_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS order_payments_accepted_idx ON order_payments (order_id)
  WHERE status = 'accepted';

CREATE TABLE IF NOT EXISTS ledger_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES customers (id),
  amount bigint NOT NULL CHECK (amount <> 0),
  balance_after bigint NOT NULL CHECK (balance_after >= 0),
  topup_id uuid UNIQUE REFERENCES topups (id),
  order_payment_id uuid UNIQUE REFERENCES order_payments (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (num_nonnulls(topup_id, order_payment_id) = 1)
);

CREATE INDEX IF NOT EXISTS ledger_customer_idx ON ledger_entries (customer_id, id DESC);

CREATE TABLE IF NOT EXISTS webhook_events (
  id text PRIMARY KEY,
  type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processed', 'dead')),
  result text,
  deliveries integer NOT NULL DEFAULT 1,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE INDEX IF NOT EXISTS webhook_events_queue_idx ON webhook_events (next_attempt_at)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS webhook_events_received_idx ON webhook_events (received_at DESC);
CREATE INDEX IF NOT EXISTS webhook_events_payment_idx ON webhook_events ((payload -> 'data' ->> 'id'));
CREATE INDEX IF NOT EXISTS webhook_events_dead_idx ON webhook_events (status) WHERE status <> 'processed';

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trigger text NOT NULL CHECK (trigger IN ('startup', 'schedule', 'manual')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'interrupted')),
  checked integer NOT NULL DEFAULT 0,
  recovered integer NOT NULL DEFAULT 0,
  issues integer NOT NULL DEFAULT 0,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS reconciliation_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES reconciliation_runs (id),
  topup_id uuid REFERENCES topups (id),
  operator_payment_id text,
  subject text NOT NULL,
  action text NOT NULL CHECK (action IN ('credited', 'failed', 'mismatch', 'unknown', 'abandoned')),
  amount bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject, action)
);

CREATE INDEX IF NOT EXISTS reconciliation_items_run_idx ON reconciliation_items (run_id);

CREATE TABLE IF NOT EXISTS reconciliation_state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  watermark timestamptz NOT NULL
);

INSERT INTO reconciliation_state (watermark) VALUES ('1970-01-01T00:00:00Z') ON CONFLICT DO NOTHING;
