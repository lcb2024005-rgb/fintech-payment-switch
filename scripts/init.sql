-- =============================================================================
-- Fintech Payment Switch — Database Schema
-- =============================================================================
-- This script runs automatically on first PostgreSQL container startup
-- via Docker entrypoint: /docker-entrypoint-initdb.d/01-init.sql
-- =============================================================================

-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- =============================================================================
-- USERS TABLE
-- =============================================================================
CREATE TABLE IF NOT EXISTS users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           VARCHAR(255) UNIQUE NOT NULL,
    password_hash   VARCHAR(255) NOT NULL,
    is_active       BOOLEAN DEFAULT TRUE,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- =============================================================================
-- WALLETS TABLE (one wallet per user)
-- =============================================================================
CREATE TABLE IF NOT EXISTS wallets (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    balance         NUMERIC(15, 2) NOT NULL DEFAULT 0.00
                    CONSTRAINT positive_balance CHECK (balance >= 0),
    currency        VARCHAR(3) NOT NULL DEFAULT 'USD',
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- =============================================================================
-- LEDGER ENTRIES TABLE (immutable financial record)
-- =============================================================================
CREATE TABLE IF NOT EXISTS ledger_entries (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id              UUID NOT NULL,
    sender_id               UUID REFERENCES users(id),
    recipient_id            UUID REFERENCES users(id),
    amount                  NUMERIC(15, 2) NOT NULL
                            CONSTRAINT positive_amount CHECK (amount > 0),
    currency                VARCHAR(3) NOT NULL DEFAULT 'USD',
    type                    VARCHAR(20) NOT NULL
                            CONSTRAINT valid_type CHECK (type IN ('payment', 'topup', 'refund', 'withdrawal')),
    status                  VARCHAR(20) NOT NULL DEFAULT 'pending'
                            CONSTRAINT valid_status CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'refunded', 'approved', 'blocked', 'settled')),
    stripe_payment_intent_id VARCHAR(255),
    idempotency_key         VARCHAR(255) UNIQUE,
    description             TEXT,
    metadata                JSONB DEFAULT '{}',
    fraud_score             NUMERIC(4, 3),
    ip_address              INET,
    created_at              TIMESTAMPTZ DEFAULT NOW()
);

-- =============================================================================
-- REFRESH TOKENS TABLE
-- =============================================================================
CREATE TABLE IF NOT EXISTS refresh_tokens (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash      VARCHAR(255) NOT NULL,
    expires_at      TIMESTAMPTZ NOT NULL,
    revoked         BOOLEAN DEFAULT FALSE,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- =============================================================================
-- INDEXES
-- =============================================================================

-- Users
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- Wallets
CREATE INDEX IF NOT EXISTS idx_wallets_user_id ON wallets(user_id);

-- Ledger entries
CREATE INDEX IF NOT EXISTS idx_ledger_payment_id ON ledger_entries(payment_id);
CREATE INDEX IF NOT EXISTS idx_ledger_sender ON ledger_entries(sender_id);
CREATE INDEX IF NOT EXISTS idx_ledger_recipient ON ledger_entries(recipient_id);
CREATE INDEX IF NOT EXISTS idx_ledger_stripe_id ON ledger_entries(stripe_payment_intent_id);
CREATE INDEX IF NOT EXISTS idx_ledger_status ON ledger_entries(status);
CREATE INDEX IF NOT EXISTS idx_ledger_idempotency ON ledger_entries(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_ledger_created_at ON ledger_entries(created_at DESC);

-- Refresh tokens
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash ON refresh_tokens(token_hash);

-- =============================================================================
-- TRIGGER: Auto-update updated_at timestamp
-- =============================================================================
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_users_updated_at ON users;
CREATE TRIGGER trigger_users_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trigger_wallets_updated_at ON wallets;
CREATE TRIGGER trigger_wallets_updated_at
    BEFORE UPDATE ON wallets
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- =============================================================================
-- SETTLEMENTS TABLE (immutable double-entry audit trail)
-- =============================================================================
CREATE TABLE IF NOT EXISTS settlements (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id      UUID NOT NULL,
    sender_id       UUID NOT NULL REFERENCES users(id),
    recipient_id    UUID NOT NULL REFERENCES users(id),
    amount          NUMERIC(15, 2) NOT NULL
                    CONSTRAINT settlement_positive_amount CHECK (amount > 0),
    currency        VARCHAR(3) NOT NULL DEFAULT 'USD',
    fraud_score     NUMERIC(4, 3),
    settled_at      TIMESTAMPTZ DEFAULT NOW()
);

-- Settlement indexes
CREATE INDEX IF NOT EXISTS idx_settlements_payment_id ON settlements(payment_id);
CREATE INDEX IF NOT EXISTS idx_settlements_sender ON settlements(sender_id);
CREATE INDEX IF NOT EXISTS idx_settlements_recipient ON settlements(recipient_id);
CREATE INDEX IF NOT EXISTS idx_settlements_settled_at ON settlements(settled_at DESC);

-- =============================================================================
-- IDEMPOTENCY KEYS TABLE (durable request deduplication)
-- =============================================================================
CREATE TABLE IF NOT EXISTS idempotency_keys (
    key             VARCHAR(255) PRIMARY KEY,
    payload_hash    VARCHAR(64) NOT NULL,
    status          VARCHAR(20) NOT NULL DEFAULT 'processing'
                    CONSTRAINT valid_idem_status CHECK (status IN ('processing', 'completed', 'failed')),
    response_code   INTEGER,
    response_body   JSONB,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    expires_at      TIMESTAMPTZ DEFAULT NOW() + INTERVAL '24 hours'
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);

-- =============================================================================
-- OUTBOX EVENTS TABLE (transactional outbox for reliable event publishing)
-- =============================================================================
CREATE TABLE IF NOT EXISTS outbox_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type      VARCHAR(50) NOT NULL,
    payload         JSONB NOT NULL,
    status          VARCHAR(20) NOT NULL DEFAULT 'pending'
                    CONSTRAINT valid_outbox_status CHECK (status IN ('pending', 'processed', 'failed')),
    attempts        INTEGER DEFAULT 0,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    processed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox_events(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_outbox_created_at ON outbox_events(created_at DESC);

-- Optional development fixtures are created explicitly by scripts/seed.js.

-- =============================================================================
-- INFORMATIONAL
-- =============================================================================
DO $$
BEGIN
    RAISE NOTICE '✅ Database schema initialized successfully.';
END $$;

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

-- Keep the bootstrap usable from psql and database drivers alike.
BEGIN;
-- Stop writers before upgrading. A snapshot records what we observed during the
-- upgrade. No transition times are inferred for already existing payments.
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS valid_status;
ALTER TABLE ledger_entries ADD CONSTRAINT valid_status CHECK (status IN
  ('pending','processing','completed','failed','refunded','approved','blocked','settled','canceled'));

ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS original_payment_id uuid REFERENCES settlements(payment_id);
CREATE INDEX IF NOT EXISTS refunds_by_payment ON ledger_entries(original_payment_id) INCLUDE (amount)
  WHERE original_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS open_wallet_debits ON ledger_entries(sender_id) INCLUDE (amount)
  WHERE type IN ('payment','refund') AND metadata->>'flow'='v2'
    AND status IN ('pending','approved','processing','completed');

-- Derive two immutable signed legs from each committed movement. The NULL
-- user is the funding clearing account opposite each simulated credit.
CREATE OR REPLACE VIEW account_postings AS
  SELECT s.payment_id,s.sender_id AS user_id,-s.amount AS amount,s.currency,s.settled_at AS posted_at
    FROM settlements s
  UNION ALL SELECT payment_id,recipient_id,amount,currency,settled_at FROM settlements
  UNION ALL SELECT payment_id,recipient_id,amount,currency,created_at FROM ledger_entries
    WHERE type='topup' AND status='completed'
  UNION ALL SELECT payment_id,NULL::uuid,-amount,currency,created_at FROM ledger_entries
    WHERE type='topup' AND status='completed';

CREATE TABLE IF NOT EXISTS payment_events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id uuid NOT NULL REFERENCES ledger_entries(payment_id),
  status varchar(20) NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  snapshot boolean NOT NULL DEFAULT false,
  UNIQUE (payment_id,status)
);
CREATE INDEX IF NOT EXISTS payment_events_order ON payment_events(payment_id,sequence);

INSERT INTO payment_events(payment_id,status,snapshot)
  SELECT payment_id,status,true FROM ledger_entries
  WHERE type='payment' AND metadata->>'flow'='v2'
  ON CONFLICT (payment_id,status) DO NOTHING;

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
CREATE INDEX IF NOT EXISTS due_charge_jobs ON outbox_events(next_attempt_at,created_at)
  WHERE event_type='charge' AND status='pending';
CREATE INDEX IF NOT EXISTS due_stream_jobs ON outbox_events(next_attempt_at,created_at)
  WHERE event_type<>'charge' AND status='pending';
CREATE INDEX IF NOT EXISTS oldest_reservation ON ledger_entries(created_at)
  WHERE type IN ('payment','refund') AND metadata->>'flow'='v2'
    AND status IN ('pending','approved','processing','completed');

-- Old dispatchers also quarantined jobs with a known reference. Reading that
-- exact intent is safe. Never requeue an unbound provider create on upgrade.
UPDATE outbox_events e SET status='pending',next_attempt_at=now()
FROM ledger_entries p WHERE e.event_type='charge' AND e.status='failed'
  AND e.payload->>'paymentId'=p.payment_id::text AND p.type='payment'
  AND p.metadata->>'flow'='v2' AND p.status='processing'
  AND p.stripe_payment_intent_id IS NOT NULL;
UPDATE outbox_events e SET status='processed',processed_at=now()
FROM ledger_entries p WHERE e.event_type='charge' AND e.status='failed'
  AND e.payload->>'paymentId'=p.payment_id::text AND p.type='payment'
  AND p.metadata->>'flow'='v2' AND p.status IN ('settled','completed','failed');

CREATE OR REPLACE FUNCTION prevent_history_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append only', TG_TABLE_NAME USING ERRCODE='23514';
END $$;
CREATE OR REPLACE TRIGGER protect_payment_events BEFORE UPDATE OR DELETE ON payment_events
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
        NEW.metadata,NEW.idempotency_key,NEW.created_at,NEW.description,NEW.ip_address)
       IS DISTINCT FROM
       (OLD.payment_id,OLD.sender_id,OLD.recipient_id,OLD.amount,OLD.currency,OLD.type,
        OLD.metadata,OLD.idempotency_key,OLD.created_at,OLD.description,OLD.ip_address)
       OR NEW.original_payment_id IS DISTINCT FROM OLD.original_payment_id
       OR (OLD.fraud_score IS NOT NULL AND NEW.fraud_score IS DISTINCT FROM OLD.fraud_score)
       OR (OLD.stripe_payment_intent_id IS NOT NULL AND
           NEW.stripe_payment_intent_id IS DISTINCT FROM OLD.stripe_payment_intent_id) THEN
      RAISE EXCEPTION 'Cannot change payment facts' USING ERRCODE='23514';
    END IF;
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
    IF NOT ((OLD.status='pending' AND NEW.status IN ('approved','blocked','canceled'))
         OR (OLD.status='approved' AND NEW.status IN ('processing','completed','failed'))
         OR (OLD.status='processing' AND NEW.status IN ('completed','failed'))
         OR (OLD.status='completed' AND NEW.status='settled')) THEN
      RAISE EXCEPTION 'Invalid transition from % to %',OLD.status,NEW.status USING ERRCODE='23514';
    END IF;
  ELSIF NEW.status<>'pending' THEN
    RAISE EXCEPTION 'Payments must start pending' USING ERRCODE='23514';
  END IF;
  IF NEW.original_payment_id IS NOT NULL OR NEW.sender_id IS NULL OR NEW.recipient_id IS NULL OR NEW.sender_id=NEW.recipient_id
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

-- A refund is a new compensating posting. Neither its direction nor its cap
-- comes from the request or Redis. Hold the original row through the cap check.
CREATE OR REPLACE FUNCTION track_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original_amount numeric;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.status<>'completed' OR NEW.status<>'settled'
       OR (to_jsonb(OLD)-'status') IS DISTINCT FROM (to_jsonb(NEW)-'status')
       OR NOT EXISTS (
         SELECT FROM settlements s WHERE s.payment_id=NEW.payment_id AND s.amount=NEW.amount
           AND s.sender_id=NEW.sender_id AND s.recipient_id=NEW.recipient_id
           AND s.currency=NEW.currency AND s.fraud_score IS NULL
       ) THEN
      RAISE EXCEPTION 'Invalid refund settlement' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT p.amount INTO original_amount FROM ledger_entries p
      JOIN settlements s USING(payment_id)
      WHERE p.payment_id=NEW.original_payment_id AND p.type='payment' AND p.status='settled'
        AND p.metadata->>'flow'='v2' AND p.metadata->>'provider'='simulated'
        AND p.sender_id=NEW.recipient_id AND p.recipient_id=NEW.sender_id
        AND s.sender_id=p.sender_id AND s.recipient_id=p.recipient_id AND s.amount=p.amount
        AND s.currency=p.currency AND p.currency='USD'
      FOR NO KEY UPDATE OF p;
    IF original_amount IS NULL OR NEW.status<>'completed' OR NEW.currency<>'USD'
       OR NEW.metadata->>'provider' IS DISTINCT FROM 'simulated'
       OR NEW.stripe_payment_intent_id IS NOT NULL OR NEW.fraud_score IS NOT NULL
       OR (SELECT sum(amount) FROM ledger_entries WHERE original_payment_id=NEW.original_payment_id)>original_amount THEN
      RAISE EXCEPTION 'Invalid refund or amount exceeds settlement' USING ERRCODE='23514';
    END IF;
  END IF;
  INSERT INTO payment_events(payment_id,status) VALUES (NEW.payment_id, NEW.status);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER record_new_refund AFTER INSERT ON ledger_entries
  FOR EACH ROW WHEN (NEW.type='refund' AND NEW.metadata->>'flow'='v2') EXECUTE FUNCTION track_refund();
CREATE OR REPLACE TRIGGER record_refund_change AFTER UPDATE ON ledger_entries
  FOR EACH ROW WHEN ((OLD.type='refund' AND OLD.metadata->>'flow'='v2')
                  OR (NEW.type='refund' AND NEW.metadata->>'flow'='v2')) EXECUTE FUNCTION track_refund();
COMMIT;
