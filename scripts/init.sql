-- =============================================================================
-- AI-Powered Fintech Payment Gateway — Database Schema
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
