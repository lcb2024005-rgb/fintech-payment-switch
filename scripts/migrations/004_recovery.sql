BEGIN;
-- Apply after 003_operations.sql.
-- Stop writers before upgrading. A snapshot records what we observed during the
-- upgrade. No transition times are inferred for already existing payments.
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS valid_status;
ALTER TABLE ledger_entries ADD CONSTRAINT valid_status CHECK (status IN
  ('pending','processing','completed','failed','refunded','approved','blocked','settled','canceled'));

CREATE INDEX IF NOT EXISTS open_wallet_debits ON ledger_entries(sender_id) INCLUDE (amount)
  WHERE type IN ('payment','refund') AND metadata->>'flow'='v2'
    AND status IN ('pending','approved','processing','completed');

-- Match the fraud worker's time range while it holds the sender's wallet lock.
CREATE INDEX IF NOT EXISTS hourly_sender_payments
  ON ledger_entries(sender_id,created_at) INCLUDE (amount)
  WHERE type='payment' AND metadata->>'flow'='v2'
    AND status IN ('approved','processing','completed','settled');

-- Match the wallet statement's cursor order, including undated legacy rows.
CREATE INDEX IF NOT EXISTS statement_sent
  ON settlements(sender_id,COALESCE(settled_at,'-infinity'::timestamptz) DESC,payment_id DESC);
CREATE INDEX IF NOT EXISTS statement_received
  ON settlements(recipient_id,COALESCE(settled_at,'-infinity'::timestamptz) DESC,payment_id DESC);
CREATE INDEX IF NOT EXISTS statement_funding
  ON ledger_entries(recipient_id,COALESCE(created_at,'-infinity'::timestamptz) DESC,payment_id DESC)
  WHERE type='topup' AND status='completed';

-- Historical projection of movements, including those before migration 007.
-- The stored journal is separate. NULL represents simulated external funding.
CREATE OR REPLACE VIEW account_postings AS
  SELECT s.payment_id,s.sender_id AS user_id,-s.amount AS amount,s.currency,s.settled_at AS posted_at
    FROM settlements s
  UNION ALL SELECT payment_id,recipient_id,amount,currency,settled_at FROM settlements
  UNION ALL SELECT payment_id,recipient_id,amount,currency,created_at FROM ledger_entries
    WHERE type='topup' AND status='completed'
  UNION ALL SELECT payment_id,NULL::uuid,-amount,currency,created_at FROM ledger_entries
    WHERE type='topup' AND status='completed';

-- Only a first installation can establish a baseline. Never disguise missing
-- events in an existing history table by reseeding it on a migration rerun.
DO $$
BEGIN
  IF to_regclass(format('%I.payment_events',current_schema())) IS NULL THEN
    CREATE TABLE payment_events (
      sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      payment_id uuid NOT NULL REFERENCES ledger_entries(payment_id),
      status varchar(20) NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      snapshot boolean NOT NULL DEFAULT false,
      UNIQUE (payment_id,status)
    );
    INSERT INTO payment_events(payment_id,status,snapshot)
      SELECT payment_id,status,true FROM ledger_entries
      WHERE type IN ('payment','refund') AND metadata->>'flow'='v2';
  END IF;
END $$;
-- Cover the reconciler's ordered scan of every event. Replace only the
-- original index in this schema, once, in the same migration transaction.
DO $$
BEGIN
  IF pg_get_indexdef(to_regclass(format('%I.payment_events_order',current_schema()))) =
     format('CREATE INDEX payment_events_order ON %I.payment_events USING btree (payment_id, sequence)',current_schema()) THEN
    EXECUTE format('DROP INDEX %I.payment_events_order',current_schema());
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS payment_events_order ON payment_events(payment_id,sequence)
  INCLUDE (status,snapshot);

-- Use the same transition rules for live writes and read-only reconciliation.
CREATE OR REPLACE FUNCTION valid_transfer_step(kind text, old_state text, new_state text)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT (kind='payment' AND old_state='pending' AND new_state IN ('approved','blocked','canceled'))
      OR (old_state='approved' AND new_state IN ('processing','completed','failed'))
      OR (old_state='processing' AND new_state IN ('completed','failed'))
      OR (old_state='completed' AND new_state='settled')
$$;

CREATE OR REPLACE FUNCTION check_payment_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.snapshot OR NOT EXISTS (
    SELECT FROM ledger_entries WHERE payment_id=NEW.payment_id AND status=NEW.status
      AND type IN ('payment','refund') AND metadata->>'flow'='v2'
  ) THEN
    RAISE EXCEPTION 'Event does not match the current transfer' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER check_payment_event_insert BEFORE INSERT ON payment_events
  FOR EACH ROW EXECUTE FUNCTION check_payment_event();

CREATE TABLE IF NOT EXISTS payment_reviewers (
  user_id uuid PRIMARY KEY REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS review_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES outbox_events(id),
  payment_id uuid NOT NULL REFERENCES ledger_entries(payment_id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  intent_id varchar(255) NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('mismatch','unavailable','completed','failed')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS review_attempts_by_job ON review_attempts(job_id,id);

-- A signed terminal notification may arrive before the create call returns.
-- Retain only the fields required to match the provider binding.
CREATE TABLE IF NOT EXISTS provider_callbacks (
  event_id varchar(255) PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES ledger_entries(payment_id),
  intent_id varchar(255) NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  outcome text NOT NULL CHECK (outcome IN ('completed','failed')),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS callbacks_by_payment ON provider_callbacks(payment_id,intent_id);

CREATE INDEX IF NOT EXISTS failed_charge_jobs ON outbox_events((payload->>'paymentId'),created_at)
  WHERE event_type='charge' AND status='failed';
CREATE INDEX IF NOT EXISTS due_provider_jobs ON outbox_events(next_attempt_at,created_at)
  WHERE event_type IN ('charge','refund') AND status='pending';
CREATE INDEX IF NOT EXISTS due_publications ON outbox_events(next_attempt_at,created_at)
  WHERE event_type NOT IN ('charge','refund') AND status='pending';
CREATE INDEX IF NOT EXISTS oldest_reservation ON ledger_entries(created_at)
  WHERE type IN ('payment','refund') AND metadata->>'flow'='v2'
    AND status IN ('pending','approved','processing','completed');

-- A late reply can leave a failed job with a known provider reference.
-- Only resume lookups. Never requeue an unbound create on upgrade.
UPDATE outbox_events e SET status='pending',next_attempt_at=now()
FROM ledger_entries p WHERE e.status='failed'
  AND e.payload->>'paymentId'=p.payment_id::text
  AND p.metadata->>'flow'='v2' AND p.status='processing'
  AND ((e.event_type='charge' AND p.type='payment' AND p.stripe_payment_intent_id IS NOT NULL)
    OR (e.event_type='refund' AND p.type='refund' AND p.provider_refund_id IS NOT NULL));
UPDATE outbox_events e SET status='processed',processed_at=now()
FROM ledger_entries p WHERE e.status='failed'
  AND e.payload->>'paymentId'=p.payment_id::text
  AND ((e.event_type='charge' AND p.type='payment') OR (e.event_type='refund' AND p.type='refund'))
  AND p.metadata->>'flow'='v2' AND p.status IN ('settled','completed','failed');

CREATE OR REPLACE FUNCTION prevent_history_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append only', TG_TABLE_NAME USING ERRCODE='23514';
END $$;
CREATE OR REPLACE TRIGGER protect_payment_events BEFORE UPDATE OR DELETE ON payment_events
  FOR EACH ROW EXECUTE FUNCTION prevent_history_edit();
CREATE OR REPLACE TRIGGER protect_activity BEFORE UPDATE OR DELETE ON payment_activity
  FOR EACH ROW EXECUTE FUNCTION prevent_history_edit();
CREATE OR REPLACE TRIGGER protect_reviews BEFORE UPDATE OR DELETE ON review_attempts
  FOR EACH ROW EXECUTE FUNCTION prevent_history_edit();
CREATE OR REPLACE TRIGGER protect_callbacks BEFORE UPDATE OR DELETE ON provider_callbacks
  FOR EACH ROW EXECUTE FUNCTION prevent_history_edit();
CREATE OR REPLACE TRIGGER protect_settlements BEFORE UPDATE OR DELETE ON settlements
  FOR EACH ROW EXECUTE FUNCTION prevent_history_edit();
CREATE OR REPLACE TRIGGER protect_credits BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW WHEN (OLD.type='topup' AND OLD.status='completed') EXECUTE FUNCTION prevent_history_edit();

CREATE OR REPLACE FUNCTION track_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW.payment_id,NEW.sender_id,NEW.recipient_id,NEW.amount,NEW.currency,NEW.type,
        NEW.metadata-'blockReason',NEW.idempotency_key,NEW.created_at,NEW.description,NEW.ip_address)
       IS DISTINCT FROM
       (OLD.payment_id,OLD.sender_id,OLD.recipient_id,OLD.amount,OLD.currency,OLD.type,
        OLD.metadata-'blockReason',OLD.idempotency_key,OLD.created_at,OLD.description,OLD.ip_address)
       OR (NEW.metadata IS DISTINCT FROM OLD.metadata AND
           (OLD.status<>'pending' OR NEW.status<>'blocked' OR
            COALESCE(NEW.metadata->>'blockReason','') NOT IN ('hourly_limit','fraud_score')))
       OR NEW.original_payment_id IS DISTINCT FROM OLD.original_payment_id
       OR (OLD.fraud_score IS NOT NULL AND NEW.fraud_score IS DISTINCT FROM OLD.fraud_score)
       OR (OLD.stripe_payment_intent_id IS NOT NULL AND
           NEW.stripe_payment_intent_id IS DISTINCT FROM OLD.stripe_payment_intent_id) THEN
      RAISE EXCEPTION 'Cannot change payment facts' USING ERRCODE='23514';
    END IF;
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
    IF NOT valid_transfer_step('payment',OLD.status,NEW.status) THEN
      RAISE EXCEPTION 'Invalid transition from % to %',OLD.status,NEW.status USING ERRCODE='23514';
    END IF;
  ELSIF NEW.status<>'pending' THEN
    RAISE EXCEPTION 'Payments must start pending' USING ERRCODE='23514';
  END IF;
  IF NEW.provider_refund_id IS NOT NULL OR NEW.original_payment_id IS NOT NULL OR NEW.sender_id IS NULL OR NEW.recipient_id IS NULL OR NEW.sender_id=NEW.recipient_id
     OR NEW.currency<>'USD' OR NOT (NEW.amount BETWEEN 0.50 AND 999999.99)
     OR NEW.fraud_score NOT BETWEEN 0 AND 1
     OR (NEW.status IN ('approved','processing','completed','settled','failed') AND NEW.fraud_score IS NULL)
     OR (NEW.status IN ('pending','canceled') AND NEW.fraud_score IS NOT NULL)
     OR ((NEW.status IN ('processing','completed','settled','failed')) <>
         (NEW.stripe_payment_intent_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'Invalid payment evidence' USING ERRCODE='23514';
  END IF;
  IF NEW.status='settled' AND NOT EXISTS (
    SELECT FROM settlements s WHERE s.payment_id=NEW.payment_id AND s.amount=NEW.amount
      AND s.sender_id=NEW.sender_id AND s.recipient_id=NEW.recipient_id
      AND s.currency=NEW.currency AND s.fraud_score=NEW.fraud_score
  ) THEN
    RAISE EXCEPTION 'Missing matching settlement' USING ERRCODE='23514';
  END IF;
  INSERT INTO payment_events(payment_id,status) VALUES(NEW.payment_id,NEW.status);
  -- A late provider response can race quarantine. The payment row is always
  -- locked before touching the failed job, including in the review endpoint.
  IF NEW.status IN ('processing','completed','failed') THEN
    UPDATE outbox_events SET status=CASE WHEN NEW.status='processing' THEN 'pending' ELSE 'processed' END,
      next_attempt_at=now(),processed_at=CASE WHEN NEW.status<>'processing' THEN now() END
    WHERE event_type='charge' AND status='failed' AND payload->>'paymentId'=NEW.payment_id::text;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER record_new_payment AFTER INSERT ON ledger_entries
  FOR EACH ROW WHEN (NEW.type='payment' AND NEW.metadata->>'flow'='v2') EXECUTE FUNCTION track_payment();
CREATE OR REPLACE TRIGGER record_payment_change AFTER UPDATE ON ledger_entries
  FOR EACH ROW WHEN ((OLD.type='payment' AND OLD.metadata->>'flow'='v2')
                  OR (NEW.type='payment' AND NEW.metadata->>'flow'='v2')) EXECUTE FUNCTION track_payment();

-- The earlier simulated-only preview had no provider_refund_id column.
-- Preserve its completed reversals when upgrading a preview database.
DROP TRIGGER IF EXISTS record_refund_change ON ledger_entries;
UPDATE ledger_entries SET provider_refund_id='sim_refund_'||payment_id
 WHERE type='refund' AND metadata->>'flow'='v2' AND metadata->>'provider'='simulated'
   AND status IN ('completed','settled') AND provider_refund_id IS NULL;

-- A refund is a new compensating posting. Neither its direction nor its cap
-- comes from the request or Redis. Hold the original row through the cap check.
CREATE OR REPLACE FUNCTION track_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original_amount numeric;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
    IF (to_jsonb(OLD)-'status'-'provider_refund_id') IS DISTINCT FROM
       (to_jsonb(NEW)-'status'-'provider_refund_id')
       OR (OLD.provider_refund_id IS NOT NULL AND NEW.provider_refund_id IS DISTINCT FROM OLD.provider_refund_id)
       OR NEW.provider_refund_id IS NULL
       OR NOT valid_transfer_step('refund',OLD.status,NEW.status) THEN
      RAISE EXCEPTION 'Invalid refund transition' USING ERRCODE='23514';
    END IF;
    IF NEW.status='settled' AND NOT EXISTS (
      SELECT FROM settlements s WHERE s.payment_id=NEW.payment_id AND s.amount=NEW.amount
        AND s.sender_id=NEW.sender_id AND s.recipient_id=NEW.recipient_id
        AND s.currency=NEW.currency AND s.fraud_score IS NULL
    ) THEN
      RAISE EXCEPTION 'Missing reversing settlement' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT p.amount INTO original_amount FROM ledger_entries p
      JOIN settlements s USING(payment_id)
      WHERE p.payment_id=NEW.original_payment_id AND p.type='payment' AND p.status='settled'
        AND p.metadata->>'flow'='v2' AND p.metadata->>'provider'=NEW.metadata->>'provider'
        AND p.metadata->>'provider' IN ('simulated','stripe-test') AND p.stripe_payment_intent_id IS NOT NULL
        AND p.sender_id=NEW.recipient_id AND p.recipient_id=NEW.sender_id
        AND s.sender_id=p.sender_id AND s.recipient_id=p.recipient_id AND s.amount=p.amount
        AND s.currency=p.currency AND p.currency='USD'
      FOR NO KEY UPDATE OF p;
    IF original_amount IS NULL OR NEW.status<>'approved' OR NEW.currency<>'USD'
       OR NEW.provider_refund_id IS NOT NULL OR NEW.stripe_payment_intent_id IS NOT NULL OR NEW.fraud_score IS NOT NULL
       OR (SELECT sum(amount) FROM ledger_entries WHERE original_payment_id=NEW.original_payment_id
             AND type='refund' AND status<>'failed')>original_amount THEN
      RAISE EXCEPTION 'Invalid refund or amount exceeds settlement' USING ERRCODE='23514';
    END IF;
  END IF;
  INSERT INTO payment_events(payment_id,status) VALUES (NEW.payment_id, NEW.status);
  IF NEW.status IN ('processing','completed','failed') THEN
    UPDATE outbox_events SET status=CASE WHEN NEW.status='processing' THEN 'pending' ELSE 'processed' END,
      next_attempt_at=now(),processed_at=CASE WHEN NEW.status<>'processing' THEN now() END
    WHERE event_type='refund' AND status='failed' AND payload->>'paymentId'=NEW.payment_id::text;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER record_new_refund AFTER INSERT ON ledger_entries
  FOR EACH ROW WHEN (NEW.type='refund' AND NEW.metadata->>'flow'='v2') EXECUTE FUNCTION track_refund();
CREATE OR REPLACE TRIGGER record_refund_change AFTER UPDATE ON ledger_entries
  FOR EACH ROW WHEN ((OLD.type='refund' AND OLD.metadata->>'flow'='v2')
                  OR (NEW.type='refund' AND NEW.metadata->>'flow'='v2')) EXECUTE FUNCTION track_refund();
COMMIT;
