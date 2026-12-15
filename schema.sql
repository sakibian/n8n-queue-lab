-- One row per payment event. The primary key is what makes a repeated webhook harmless.
CREATE TABLE IF NOT EXISTS purchases (
  event_id    text PRIMARY KEY,
  email       text NOT NULL,
  product     text NOT NULL,
  amount      integer NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  received_at timestamptz NOT NULL DEFAULT now(),
  claimed_at  timestamptz NOT NULL DEFAULT now(),
  swept       integer NOT NULL DEFAULT 0,   -- times the sweeper had to pick it up
  done_at     timestamptz
);
CREATE INDEX IF NOT EXISTS purchases_pending ON purchases (claimed_at) WHERE status = 'pending';
