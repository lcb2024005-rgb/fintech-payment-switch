async function reconcile(db) {
  const { rows } = await db.query(`
    WITH expected AS (
      SELECT user_id,'USD' AS currency,SUM(amount) AS balance
      FROM journal_postings WHERE user_id IS NOT NULL GROUP BY user_id
    ), required_jobs AS (
      SELECT payment_id, CASE
        WHEN status='pending' THEN 'fraud_check'
        WHEN status='completed' THEN 'settlement'
        WHEN type='refund' THEN 'refund'
        ELSE 'charge'
      END AS event_type
      FROM ledger_entries WHERE type IN ('payment','refund') AND metadata->>'flow'='v2'
        AND status IN ('pending','approved','processing','completed')
    ), history AS (
      SELECT payment_id,status,snapshot,lag(status) OVER timeline AS prior_status,
             lead(status) OVER timeline AS next_status
      FROM payment_events
      WINDOW timeline AS (PARTITION BY payment_id ORDER BY sequence)
    ), anomalies AS (
      SELECT 'wallet balance mismatch' AS issue, COALESCE(w.user_id,e.user_id) AS id,
        w.balance AS actual, COALESCE(e.balance,0) AS expected
      FROM wallets w FULL JOIN expected e USING(user_id,currency)
      WHERE w.balance IS DISTINCT FROM COALESCE(e.balance,0)
      UNION ALL
      -- Compare both legs with the receipt. Movements before the opening
      -- balances were created have no entry of their own.
      SELECT 'journal mismatch',m.payment_id,c.amount,m.amount FROM (
        SELECT payment_id,sender_id,recipient_id,amount,settled_at AS moved_at FROM settlements
        UNION ALL SELECT payment_id,NULL,recipient_id,amount,created_at FROM ledger_entries
          WHERE type='topup' AND status='completed'
      ) m LEFT JOIN journal_postings c ON c.payment_id=m.payment_id AND c.amount>0
        LEFT JOIN journal_postings d ON d.payment_id=m.payment_id AND d.amount<0
      WHERE (c.payment_id IS NULL AND m.moved_at>(
          SELECT COALESCE(max(posted_at),'-infinity') FROM journal_postings WHERE opening_user_id IS NOT NULL))
        OR (c.payment_id IS NOT NULL AND (c.user_id,c.amount,d.user_id,d.amount)
          IS DISTINCT FROM (m.recipient_id,m.amount,m.sender_id,-m.amount))
      UNION ALL
      SELECT 'settlement mismatch', COALESCE(s.payment_id,l.payment_id),s.amount,l.amount
      FROM settlements s FULL JOIN ledger_entries l USING(payment_id)
      WHERE (s.payment_id IS NOT NULL AND (
          l.type NOT IN ('payment','refund') OR l.status IS DISTINCT FROM 'settled'
          OR (s.sender_id,s.recipient_id,s.amount,s.currency,s.fraud_score)
             IS DISTINCT FROM (l.sender_id,l.recipient_id,l.amount,l.currency,l.fraud_score)
          OR (l.type='payment' AND (l.stripe_payment_intent_id IS NULL OR l.fraud_score IS NULL))
          OR (l.type='refund' AND l.provider_refund_id IS NULL)))
         OR (l.status='settled' AND s.payment_id IS NULL)
      UNION ALL
      SELECT 'legacy or unsupported entry',payment_id,NULL,NULL FROM ledger_entries
      WHERE (type IN ('payment','refund') AND metadata->>'flow' IS DISTINCT FROM 'v2')
         OR type NOT IN ('payment','topup','refund')
      UNION ALL
      SELECT 'refund mismatch',r.payment_id,r.amount,s.amount FROM ledger_entries r
      LEFT JOIN settlements s ON s.payment_id=r.original_payment_id
      LEFT JOIN ledger_entries p ON p.payment_id=s.payment_id
      WHERE r.type='refund' AND (p.type IS DISTINCT FROM 'payment' OR
        (r.sender_id,r.recipient_id,r.currency) IS DISTINCT FROM (s.recipient_id,s.sender_id,s.currency))
      UNION ALL
      SELECT 'excess refunds',s.payment_id,SUM(r.amount),s.amount FROM settlements s
      JOIN ledger_entries r ON r.original_payment_id=s.payment_id AND r.type='refund' AND r.status<>'failed'
      GROUP BY s.payment_id,s.amount HAVING SUM(r.amount)>s.amount
      UNION ALL
      SELECT 'over-reserved wallet',w.user_id,w.balance,sum(p.amount)
      FROM wallets w JOIN ledger_entries p ON p.sender_id=w.user_id
      WHERE p.type IN ('payment','refund') AND p.metadata->>'flow'='v2'
        AND p.status IN ('pending','approved','processing','completed')
      GROUP BY w.user_id,w.balance HAVING sum(p.amount)>w.balance
      UNION ALL
      SELECT 'stalled payment',payment_id,NULL,NULL FROM ledger_entries
      WHERE type IN ('payment','refund') AND metadata->>'flow'='v2' AND status IN ('pending','approved','processing','completed')
        AND metadata->>'chargeback' IS NULL AND created_at<NOW()-INTERVAL '15 minutes'
      UNION ALL
      SELECT 'failed outbox event',id,NULL,NULL FROM outbox_events WHERE status='failed'
      UNION ALL
      -- One finding per transfer. Snapshots establish a first observation only.
      SELECT 'payment history mismatch',p.payment_id,NULL,NULL
      FROM ledger_entries p LEFT JOIN history h USING(payment_id)
      WHERE p.type IN ('payment','refund') AND p.metadata->>'flow'='v2' AND (
        h.payment_id IS NULL
        OR (h.prior_status IS NULL AND NOT h.snapshot
            AND h.status<>CASE WHEN p.type='payment' THEN 'pending' ELSE 'approved' END)
        OR (h.prior_status IS NOT NULL
            AND (h.snapshot OR NOT valid_transfer_step(p.type,h.prior_status,h.status)))
        OR (h.next_status IS NULL AND h.status IS DISTINCT FROM p.status))
      GROUP BY p.payment_id
      UNION ALL
      -- Leased work is still pending. Quarantined jobs are reported above.
      -- A processed row alone cannot resume an unfinished transfer after restore.
      SELECT 'missing ' || j.event_type || ' job', j.payment_id,NULL,NULL FROM required_jobs j
      WHERE NOT EXISTS (
        SELECT 1 FROM outbox_events e WHERE (e.status='pending' OR e.status='failed')
          AND e.event_type=j.event_type AND e.payload->>'paymentId'=j.payment_id::text)
      UNION ALL
      -- A hold that is not placed yet has no ledger entry to require its job.
      SELECT 'missing chargeback job',c.payment_id,NULL,NULL FROM chargebacks c
      JOIN outbox_events e ON e.id=c.job_id WHERE c.status='open' AND e.status<>'pending'
      UNION ALL
      SELECT 'chargeback mismatch',c.payment_id,c.amount,h.amount FROM chargebacks c
      LEFT JOIN ledger_entries h ON h.payment_id=c.hold_id
      WHERE (c.status='lost' AND (h.status IS NULL OR h.status NOT IN ('completed','settled')))
         OR (c.status='won' AND h.status<>'failed')
         OR (h.payment_id IS NOT NULL AND (h.amount<>c.amount OR h.original_payment_id<>c.payment_id))
      UNION ALL
      SELECT 'missing wallet',u.id,NULL,NULL FROM users u LEFT JOIN wallets w ON w.user_id=u.id
      WHERE w.id IS NULL
    ) SELECT *,COUNT(*) OVER() AS issue_count FROM anomalies ORDER BY issue,id LIMIT 100`);
  return rows;
}

module.exports = { reconcile };
