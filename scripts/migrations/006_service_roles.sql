BEGIN;
-- Optional. Apply after 005_chargebacks.sql as the schema owner with CREATEROLE.
-- Gives each service only the writes it makes. The migration creates group roles
-- without a login or password. Attach real logins as docs/operations.md shows.
DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['switch_gateway','switch_fraud','switch_ledger'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', name);
    END IF;
    -- Start from nothing so a rerun also removes a grant that was dropped here.
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', current_schema(), name);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', current_schema(), name);
  END LOOP;
  EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO switch_gateway', current_schema());
  -- The journal uses owner-only identity sequences. Only activity uses bigserial.
  GRANT USAGE ON SEQUENCE payment_activity_id_seq TO switch_gateway;
  IF to_regclass(format('%I.journal_postings',current_schema())) IS NOT NULL THEN
    REVOKE SELECT ON ledger_accounts, journal_entries, postings FROM switch_gateway;
    GRANT SELECT ON journal_postings TO switch_ledger;
  END IF;
END $$;

-- SELECT ... FOR UPDATE needs UPDATE on one column. Where a service only locks a
-- row, grant a timestamp so that it cannot change a balance, owner or posting.
ALTER TABLE payment_reviewers ADD COLUMN IF NOT EXISTS granted_at timestamptz NOT NULL DEFAULT now();

-- Gateway: accepts requests and records provider results. It cannot insert a
-- settlement, and the triggers refuse to settle a payment without one. It also
-- cannot make anyone an operator or a reviewer.
GRANT INSERT (id,email,password_hash) ON users TO switch_gateway;
GRANT UPDATE (updated_at) ON users TO switch_gateway;
GRANT INSERT, UPDATE (balance) ON wallets TO switch_gateway;
GRANT INSERT, UPDATE (status,stripe_payment_intent_id,provider_refund_id) ON ledger_entries TO switch_gateway;
GRANT INSERT, UPDATE ON refresh_tokens, idempotency_keys, outbox_events, payment_disputes, chargebacks TO switch_gateway;
GRANT INSERT ON payment_events, payment_activity, review_attempts, provider_callbacks TO switch_gateway;
GRANT INSERT, UPDATE (resolved_by,resolved_at,resolution) ON provider_exceptions TO switch_gateway;
GRANT UPDATE (granted_at) ON payment_reviewers TO switch_gateway;

-- Fraud engine: decides pending payments. It cannot read wallets, accounts,
-- passwords or sessions.
GRANT SELECT ON ledger_entries, settlements, outbox_events, payment_events TO switch_fraud;
GRANT UPDATE (status,fraud_score,metadata) ON ledger_entries TO switch_fraud;
GRANT INSERT, UPDATE (status,next_attempt_at,processed_at) ON outbox_events TO switch_fraud;
GRANT INSERT ON payment_events TO switch_fraud;

-- Ledger: the only service that can post a settlement.
GRANT SELECT ON ledger_entries, wallets, settlements, outbox_events, payment_events TO switch_ledger;
GRANT UPDATE (status) ON ledger_entries TO switch_ledger;
GRANT UPDATE (balance) ON wallets TO switch_ledger;
GRANT INSERT, UPDATE (settled_at) ON settlements TO switch_ledger;
GRANT UPDATE (status,next_attempt_at,processed_at) ON outbox_events TO switch_ledger;
GRANT INSERT ON payment_events TO switch_ledger;
COMMIT;
