// Compare full PostgreSQL timestamps. Legacy rows with no posting time sort
// last but keep postedAt=null in the response. Only SQL constants are interpolated.
function pageEnd(time, id) {
  const key = `COALESCE(${time}, '-infinity'::timestamptz)`;
  return `AND ($2::uuid IS NULL OR (${key}, ${id}) < (SELECT sort_time,payment_id FROM anchor))
          ORDER BY ${key} DESC, ${id} DESC LIMIT $3`;
}

// No one source can contribute more than a page to the merged result.
// Limit each ordered index scan before combining the signed postings. The
// cursor must belong to this wallet, including when the wallet ID is an alias.
const statementSql = `
  WITH anchor AS (
    SELECT COALESCE(posted_at, '-infinity'::timestamptz) AS sort_time, payment_id
    FROM account_postings WHERE user_id=$1 AND payment_id=$2
  )
  SELECT payment_id AS "paymentId", type, amount, currency, posted_at AS "postedAt"
  FROM (
    (SELECT s.payment_id, p.type, -s.amount AS amount, s.currency, s.settled_at AS posted_at
     FROM settlements s JOIN ledger_entries p USING(payment_id)
     WHERE s.sender_id=$1 ${pageEnd('s.settled_at','s.payment_id')})
    UNION ALL
    (SELECT s.payment_id, p.type, s.amount, s.currency, s.settled_at
     FROM settlements s JOIN ledger_entries p USING(payment_id)
     WHERE s.recipient_id=$1 ${pageEnd('s.settled_at','s.payment_id')})
    UNION ALL
    (SELECT payment_id, type, amount, currency, created_at
     FROM ledger_entries
     WHERE recipient_id=$1 AND type='topup' AND status='completed'
       ${pageEnd('created_at','payment_id')})
  ) AS postings
  ORDER BY COALESCE(posted_at, '-infinity'::timestamptz) DESC, payment_id DESC LIMIT $3`;

module.exports = { statementSql };
