CREATE TABLE IF NOT EXISTS payments (
  id text PRIMARY KEY,
  reference text NOT NULL UNIQUE,
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  failure_reason text,
  outcome text NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  delivery text NOT NULL CHECK (delivery IN ('normal', 'lost', 'delayed', 'duplicate')),
  delay_ms integer NOT NULL DEFAULT 0,
  settle_at timestamptz NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payments_updated_idx ON payments (updated_at, id);
CREATE INDEX IF NOT EXISTS payments_settle_idx ON payments (settle_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS events (
  id text PRIMARY KEY,
  payment_id text NOT NULL REFERENCES payments (id),
  payload jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('scheduled', 'delivered', 'lost', 'exhausted')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS events_due_idx ON events (next_attempt_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS events_payment_idx ON events (payment_id);
