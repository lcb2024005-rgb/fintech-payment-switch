BEGIN;
-- Apply after 004_recovery.sql. Additive. Older gateways ignore both tables.

-- A card issuer can reverse a charge long after both wallets were posted. The
-- hold is an ordinary refund entry, so the reservation, the refund cap, the
-- reversing settlement and reconciliation all apply to it unchanged.
CREATE TABLE IF NOT EXISTS chargebacks (
  id text PRIMARY KEY CHECK (id ~ '^(dp|du)_[A-Za-z0-9_]+$'),
  payment_id uuid NOT NULL REFERENCES ledger_entries(payment_id),
  -- Chosen on arrival. The ledger entry appears once the money can be held.
  hold_id uuid NOT NULL UNIQUE,
  job_id uuid NOT NULL REFERENCES outbox_events(id),
  amount numeric(15,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  evidence_due timestamptz,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','won','lost')),
  -- Why the money is not held. The worker keeps trying until this clears.
  problem text CHECK (problem IN ('insufficient_funds','exceeds_remaining')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK ((status='open') = (closed_at IS NULL)),
  CHECK (status='open' OR problem IS NULL)
);
CREATE INDEX IF NOT EXISTS chargebacks_by_payment ON chargebacks(payment_id);
CREATE INDEX IF NOT EXISTS open_chargebacks ON chargebacks(opened_at) WHERE status='open';

-- Differences between the provider's records and this ledger. Each needs a
-- person: the ledger never changes a posted balance to match a report.
CREATE TABLE IF NOT EXISTS provider_exceptions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('unknown_payment','amount_mismatch','duplicate_charge',
    'charged_but_not_paid','not_recorded','missing_at_provider','refund_failed_after_posting')),
  reference text NOT NULL,
  payment_id uuid REFERENCES ledger_entries(payment_id),
  detected_at timestamptz NOT NULL DEFAULT now(),
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  resolution text CHECK (length(resolution) BETWEEN 1 AND 500),
  UNIQUE (kind,reference),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL) AND (resolved_at IS NULL) = (resolution IS NULL))
);
CREATE INDEX IF NOT EXISTS open_provider_exceptions ON provider_exceptions(id) WHERE resolved_at IS NULL;

CREATE OR REPLACE FUNCTION protect_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.resolved_at IS NOT NULL
     OR (NEW.id,NEW.kind,NEW.reference,NEW.payment_id,NEW.detected_at)
        IS DISTINCT FROM (OLD.id,OLD.kind,OLD.reference,OLD.payment_id,OLD.detected_at) THEN
    RAISE EXCEPTION 'A provider exception can only be resolved once' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER protect_provider_exceptions BEFORE UPDATE OR DELETE ON provider_exceptions
  FOR EACH ROW EXECUTE FUNCTION protect_resolution();
COMMIT;
