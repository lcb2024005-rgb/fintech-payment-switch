BEGIN;
-- Pause all v1 writers first. Duplicate IDs must be investigated, never silently deleted.
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment ON ledger_entries(payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_settlement ON settlements(payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_provider_intent ON ledger_entries(stripe_payment_intent_id)
    WHERE stripe_payment_intent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pending_dispatch ON outbox_events(next_attempt_at, created_at)
    WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_reserved_funds ON ledger_entries(sender_id) INCLUDE (amount)
    WHERE type='payment' AND metadata->>'flow'='v2'
      AND status IN ('pending','approved','processing','completed');
COMMIT;
