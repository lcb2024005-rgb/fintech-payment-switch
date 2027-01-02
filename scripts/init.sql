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
-- LEDGER ENTRIES TABLE (payment, refund and funding lifecycle)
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
-- SETTLEMENTS TABLE (one receipt per settled payment or refund)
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

-- USD journal. Stop writers and verify existing balances before cutover.
-- Keep this block in sync with the end of scripts/init.sql.
BEGIN;
LOCK TABLE ledger_entries, settlements, wallets IN SHARE ROW EXCLUSIVE MODE;

-- One account per wallet and exactly one external funding account (NULL user).
CREATE TABLE IF NOT EXISTS ledger_accounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid UNIQUE NULLS NOT DISTINCT REFERENCES wallets(user_id)
);
CREATE TABLE IF NOT EXISTS journal_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id uuid UNIQUE REFERENCES ledger_entries(payment_id),
  opening_user_id uuid UNIQUE REFERENCES wallets(user_id),
  posted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (num_nonnulls(payment_id, opening_user_id) = 1)
);
CREATE TABLE IF NOT EXISTS postings (
  entry_id bigint NOT NULL REFERENCES journal_entries(id),
  account_id bigint NOT NULL REFERENCES ledger_accounts(id),
  amount numeric(15,2) NOT NULL CHECK (amount <> 0 AND amount <> 'NaN'),
  credit boolean GENERATED ALWAYS AS (amount > 0) STORED,
  PRIMARY KEY (entry_id, credit)
);

-- At commit both slots must be filled. The primary key then prevents even
-- an INSERT from adding another leg to an already committed entry.
CREATE OR REPLACE FUNCTION check_journal_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM postings WHERE entry_id=NEW.id GROUP BY entry_id
    HAVING count(*)=2 AND sum(amount)=0 AND min(account_id)<>max(account_id)
  ) THEN
    RAISE EXCEPTION 'Unbalanced journal entry %', NEW.id USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS balanced_entry ON journal_entries;
CREATE CONSTRAINT TRIGGER balanced_entry AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_entry();

CREATE OR REPLACE FUNCTION reject_journal_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append only', TG_TABLE_NAME USING ERRCODE='23514';
END $$;
CREATE OR REPLACE TRIGGER protect_accounts BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_edit();
CREATE OR REPLACE TRIGGER protect_entries BEFORE UPDATE OR DELETE OR TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_edit();
CREATE OR REPLACE TRIGGER protect_postings BEFORE UPDATE OR DELETE OR TRUNCATE ON postings
  FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_edit();

CREATE OR REPLACE FUNCTION open_wallet_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF NEW.currency <> 'USD' THEN RAISE EXCEPTION 'Journal requires USD wallets'; END IF;
  INSERT INTO ledger_accounts(user_id) VALUES (NEW.user_id);
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER wallet_account AFTER INSERT ON wallets
  FOR EACH ROW EXECUTE FUNCTION open_wallet_account();

CREATE OR REPLACE FUNCTION journal_topup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE entry bigint;
BEGIN
  IF NEW.currency <> 'USD' THEN RAISE EXCEPTION 'Journal requires USD top-ups'; END IF;
  INSERT INTO journal_entries(payment_id) VALUES (NEW.payment_id) RETURNING id INTO entry;
  INSERT INTO postings(entry_id,account_id,amount) VALUES
    (entry,(SELECT id FROM ledger_accounts WHERE user_id IS NULL),-NEW.amount),
    (entry,(SELECT id FROM ledger_accounts WHERE user_id=NEW.recipient_id),NEW.amount);
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER post_topup AFTER INSERT ON ledger_entries
  FOR EACH ROW WHEN (NEW.type='topup' AND NEW.status='completed') EXECUTE FUNCTION journal_topup();

-- One statement for the whole batch, including a batch of one. Refunds and
-- lost chargebacks arrive as settlements with the original parties reversed.
CREATE OR REPLACE FUNCTION journal_settlements() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF EXISTS (SELECT FROM transfers WHERE currency <> 'USD') THEN
    RAISE EXCEPTION 'Journal requires USD settlements';
  END IF;
  WITH entries AS (
    INSERT INTO journal_entries(payment_id) SELECT payment_id FROM transfers
    RETURNING id,payment_id
  )
  INSERT INTO postings(entry_id,account_id,amount)
    SELECT e.id,a.id,leg.amount FROM transfers t JOIN entries e USING(payment_id)
    CROSS JOIN LATERAL (VALUES (t.sender_id,-t.amount),(t.recipient_id,t.amount)) leg(user_id,amount)
    LEFT JOIN ledger_accounts a ON a.user_id=leg.user_id;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER post_settlements AFTER INSERT ON settlements
  REFERENCING NEW TABLE AS transfers FOR EACH STATEMENT EXECUTE FUNCTION journal_settlements();

-- Service logins may cause a posting only through the source tables. Resolve
-- names against this installation, even if the caller changes search_path.
DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['open_wallet_account','journal_topup','journal_settlements','check_journal_entry'] LOOP
    EXECUTE format('ALTER FUNCTION %I() SET search_path=pg_catalog,%I,pg_temp',fn,current_schema());
    EXECUTE format('REVOKE ALL ON FUNCTION %I() FROM PUBLIC',fn);
  END LOOP;
END $$;

CREATE OR REPLACE VIEW journal_postings AS
  SELECT j.id AS entry_id,j.payment_id,j.opening_user_id,j.posted_at,a.user_id,p.amount
  FROM journal_entries j JOIN postings p ON p.entry_id=j.id JOIN ledger_accounts a ON a.id=p.account_id;

-- The external account marks the cutover. Never turn a later discrepancy
-- into a new opening credit on a rerun. No historical events are inferred.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM ledger_accounts WHERE user_id IS NULL) THEN
    IF EXISTS (SELECT FROM wallets WHERE currency <> 'USD') THEN
      RAISE EXCEPTION 'Journal requires USD wallets';
    END IF;
    INSERT INTO ledger_accounts(user_id) VALUES (NULL);
    INSERT INTO ledger_accounts(user_id) SELECT user_id FROM wallets;
    WITH openings AS (
      INSERT INTO journal_entries(opening_user_id) SELECT user_id FROM wallets WHERE balance<>0
      RETURNING id,opening_user_id
    )
    INSERT INTO postings(entry_id,account_id,amount)
      SELECT o.id,leg.account_id,leg.amount FROM openings o
      JOIN wallets w ON w.user_id=o.opening_user_id JOIN ledger_accounts a ON a.user_id=w.user_id
      CROSS JOIN LATERAL (VALUES (a.id,w.balance),
        ((SELECT id FROM ledger_accounts WHERE user_id IS NULL),-w.balance)) leg(account_id,amount);
  END IF;
END $$;

-- Existing installations may already have applied optional migration 006.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_roles WHERE rolname='switch_ledger' AND has_table_privilege(oid,'settlements','INSERT')
  ) THEN
    GRANT SELECT ON journal_postings TO switch_ledger, switch_gateway;
  END IF;
END $$;
COMMIT;
