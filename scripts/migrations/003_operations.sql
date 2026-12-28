BEGIN;

-- Grants are explicit database operations. Registration never chooses a role.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_operator BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS original_payment_id UUID REFERENCES ledger_entries(payment_id);
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS provider_refund_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_provider_refund ON ledger_entries(provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_refund_parent ON ledger_entries(original_payment_id)
  WHERE original_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_refund_holds ON ledger_entries(sender_id) INCLUDE (amount)
  WHERE type='refund' AND status IN ('approved','processing','completed');
CREATE INDEX IF NOT EXISTS idx_open_age ON ledger_entries(created_at)
  WHERE type IN ('payment','refund') AND status IN ('pending','approved','processing','completed');
CREATE INDEX IF NOT EXISTS idx_failed_jobs ON outbox_events((payload->>'paymentId')) WHERE status='failed';

CREATE TABLE IF NOT EXISTS payment_disputes (
  payment_id UUID PRIMARY KEY REFERENCES ledger_entries(payment_id),
  opened_by UUID NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','rejected')),
  decided_by UUID REFERENCES users(id),
  decision_note TEXT,
  decided_at TIMESTAMPTZ,
  refund_id UUID UNIQUE REFERENCES ledger_entries(payment_id),
  CHECK ((status='approved') = (refund_id IS NOT NULL)),
  CHECK ((status='open') = (decided_by IS NULL)),
  CHECK (decided_by IS DISTINCT FROM opened_by)
);

CREATE TABLE IF NOT EXISTS payment_activity (
  id BIGSERIAL PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES ledger_entries(payment_id),
  actor_id UUID NOT NULL REFERENCES users(id),
  action TEXT NOT NULL CHECK (action IN ('reviewed','disputed','approved','rejected','refund')),
  note TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 500),
  refund_id UUID REFERENCES ledger_entries(payment_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_activity ON payment_activity(payment_id,id DESC);
COMMIT;
