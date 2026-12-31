const pageSize = 50;

// A failed outbox row is the case. No second queue can drift from the payment.
// Reviewers cannot act on either side of one of their own transfers.
// Drive lookups from rare failed jobs. A bounded lateral lookup by the unique
// payment key keeps the planner from walking every approved reservation.
// Guard the UUID cast so malformed or noncanonical keys stay quarantined.
const openCases = `
  FROM outbox_events e
  JOIN LATERAL (
    SELECT * FROM ledger_entries WHERE payment_id=CASE
      WHEN (e.payload->>'paymentId') COLLATE "C" ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN (e.payload->>'paymentId')::uuid END
    LIMIT 1
  ) p ON true
  JOIN payment_reviewers r ON r.user_id=$1
  JOIN users u ON u.id=r.user_id AND u.is_active
  LEFT JOIN ledger_entries original ON original.payment_id=p.original_payment_id
  WHERE e.status='failed' AND p.status='approved'
    AND p.metadata->>'flow'='v2' AND p.metadata->>'provider'='stripe-test'
    AND ((e.event_type='charge' AND p.type='payment' AND p.stripe_payment_intent_id IS NULL AND p.fraud_score IS NOT NULL)
      OR (e.event_type='refund' AND p.type='refund' AND p.provider_refund_id IS NULL
        AND original.type='payment' AND original.status='settled'
        AND original.sender_id=p.recipient_id AND original.recipient_id=p.sender_id
        AND original.metadata->>'provider'='stripe-test'))
    AND r.user_id NOT IN (p.sender_id,p.recipient_id)`;

const list = `SELECT e.id AS "jobId", e.event_type AS operation, p.payment_id AS "paymentId", p.amount, p.currency,
        p.original_payment_id AS "originalPaymentId",
        e.created_at AS "queuedAt", e.attempts,
        ARRAY(SELECT DISTINCT c.intent_id FROM provider_callbacks c
              WHERE c.payment_id=p.payment_id ORDER BY c.intent_id LIMIT 5) AS "callbackReferences"
 ${openCases} AND ($2::uuid IS NULL OR e.id>$2) ORDER BY e.id LIMIT ${pageSize+1}`;

const find = `SELECT p.payment_id, p.amount, original.stripe_payment_intent_id AS intent
  ${openCases} AND e.id=$2 AND e.event_type=$3`;

const lock = find + ' FOR UPDATE OF p FOR SHARE OF r,u';

module.exports = { list, find, lock, pageSize };
