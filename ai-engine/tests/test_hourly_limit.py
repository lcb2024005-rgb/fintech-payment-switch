"""Run the fraud decision transaction against isolated PostgreSQL tables."""

import asyncio
import os
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from psycopg.conninfo import make_conninfo

from src.config import settings
from src.services import db

pytestmark = pytest.mark.skipif(not os.getenv("TEST_DATABASE_URL"), reason="requires disposable PostgreSQL")
SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"


@pytest.fixture(scope="module")
def database():
    schema = "hourly_" + uuid4().hex
    url = os.environ["TEST_DATABASE_URL"]
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            conn.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
            for name in ("init.sql", "migrations/003_operations.sql", "migrations/004_recovery.sql",
                         "migrations/005_chargebacks.sql"):
                conn.execute((SCRIPTS / name).read_text(encoding="utf-8"))
            with patch.object(settings, "database_url", make_conninfo(url, options=f"-csearch_path={schema}")):
                yield conn
        finally:
            conn.rollback()
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


@pytest.fixture
def wallet(database, monkeypatch):
    conn = database
    monkeypatch.setattr(settings, "hourly_send_limit", Decimal("10000"))
    sender, recipient = uuid4(), uuid4()
    for user in (sender, recipient):
        conn.execute("INSERT INTO users(id,email,password_hash) VALUES(%s,%s,'unused')",
                     (user, f"{user}@example.test"))
        conn.execute("""WITH funded AS (
            INSERT INTO wallets(user_id,balance) VALUES(%s,100000) RETURNING user_id,balance
            ) INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
              SELECT gen_random_uuid(),user_id,balance,'topup','completed' FROM funded""", (user,))

    def payment(offset, amount):
        payment_id = str(uuid4())
        conn.execute(
            """INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,type,status,metadata,amount,created_at)
               VALUES(%s,%s,%s,'payment','pending','{"flow":"v2"}',%s,
                      timestamptz '2026-04-01 12:00:00+00' + %s::interval)""",
            (payment_id, sender, recipient, amount, offset))
        return payment_id

    return conn, payment


def decide(*payment_ids):
    async def run():
        await db.init_pool()
        try:
            return await asyncio.gather(*(db.update_transaction_status(pid, "approved", 0.1)
                                          for pid in payment_ids))
        finally:
            await db.close_pool()

    # Async psycopg needs a selector loop on Windows.
    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        return runner.run(run())


@pytest.mark.parametrize("history,amount,expected", [
    ([("2 hours", 8000)], 3000, "approved"),
    ([("-1 hour", 8000), ("1 hour", 8000)], 3000, "approved"),
    ([("-40 minutes", 4000), ("40 minutes", 4000)], 3000, "approved"),
    ([("-20 minutes", 4000), ("20 minutes", 4000)], 3000, "blocked"),
    ([("-50 minutes", 5000), ("5 minutes", 3000), ("40 minutes", 1000)], 2500, "blocked"),
    ([("00:59:59.999999", 7000)], Decimal("3000.01"), "blocked"),
    ([("-00:59:59.999999", 7000)], Decimal("3000.01"), "blocked"),
    ([("0 seconds", 7000)], 3000, "approved"),
    ([("0 seconds", 7000)], Decimal("3000.01"), "blocked"),
    ([], 12000, "approved"),
])
def test_limit_checks_every_hour_containing_the_candidate(wallet, history, amount, expected):
    conn, payment = wallet
    pending = payment("0 seconds", amount)
    for offset, value in history:
        other = payment(offset, value)
        conn.execute("UPDATE ledger_entries SET status='approved', fraud_score=0.1 WHERE payment_id=%s", (other,))
    assert decide(pending) == [expected]
    reason, = conn.execute("SELECT metadata->>'blockReason' FROM ledger_entries WHERE payment_id=%s",
                           (pending,)).fetchone()
    assert reason == ("hourly_limit" if expected == "blocked" else None)
    jobs, = conn.execute("SELECT count(*) FROM outbox_events WHERE event_type='charge' AND payload->>'paymentId'=%s",
                         (pending,)).fetchone()
    assert jobs == int(expected == "approved")


def test_racing_decisions_and_redelivery_create_one_charge(wallet):
    conn, payment = wallet
    a, b = payment("-25 minutes", 5100), payment("25 minutes", 5100)
    results = decide(a, b, a)
    assert results.count("approved") == results.count("blocked") == results.count(None) == 1
    jobs, = conn.execute("SELECT count(*) FROM outbox_events WHERE event_type='charge' AND payload->>'paymentId'=ANY(%s)",
                         ([a, b],)).fetchone()
    assert jobs == 1


def test_zero_limit_disables_the_window_check(wallet, monkeypatch):
    _, payment = wallet
    monkeypatch.setattr(settings, "hourly_send_limit", Decimal("0"))
    assert decide(payment("0 seconds", 5100), payment("1 minute", 5100)) == ["approved", "approved"]


def test_canonical_lookup_returns_to_idle_without_an_explicit_transaction(wallet, monkeypatch):
    _, payment = wallet
    candidate = payment("0 seconds", 12)
    states = []
    execute = psycopg.AsyncConnection.execute

    async def observe(conn, *args, **kwargs):
        cursor = await execute(conn, *args, **kwargs)
        states.append(conn.info.transaction_status)
        return cursor

    async def lookup():
        await db.init_pool()
        try:
            assert (await db.pending_payment(candidate)).amount == 12
        finally:
            await db.close_pool()

    monkeypatch.setattr(psycopg.AsyncConnection, "execute", observe)
    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        runner.run(lookup())
    assert states == [psycopg.pq.TransactionStatus.IDLE]


def test_waiting_approval_sees_commit_that_releases_sender_lock(wallet):
    conn, payment = wallet
    earlier, candidate = payment("-10 minutes", 6000), payment("0 seconds", 5000)

    async def run():
        await db.init_pool()
        try:
            with conn.transaction():
                conn.execute("""SELECT pg_advisory_xact_lock(hashtextextended(sender_id::text, 0))
                    FROM ledger_entries WHERE payment_id=%s""", (candidate,))
                waiter = asyncio.create_task(db.update_transaction_status(candidate, "approved", 0.1))
                for _ in range(250):
                    if conn.execute("""SELECT 1 FROM pg_locks WHERE NOT granted
                        AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1""").fetchone():
                        break
                    await asyncio.sleep(.02)
                else:
                    waiter.cancel()
                    await asyncio.gather(waiter, return_exceptions=True)
                    pytest.fail("Decision never waited for the sender")
                conn.execute("UPDATE ledger_entries SET status='approved', fraud_score=0.1 WHERE payment_id=%s",
                             (earlier,))
            assert await asyncio.wait_for(waiter, 5) == "blocked"
        finally:
            await db.close_pool()

    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        runner.run(run())
    assert conn.execute("SELECT metadata->>'blockReason' FROM ledger_entries WHERE payment_id=%s",
                        (candidate,)).fetchone() == ("hourly_limit",)


def test_refused_charge_job_rolls_back_the_decision_and_history(wallet):
    conn, payment = wallet
    candidate = payment("0 seconds", 12)
    conn.execute(sql.SQL("""ALTER TABLE outbox_events ADD CONSTRAINT reject_charge
        CHECK (event_type <> 'charge' OR payload->>'paymentId' <> {})""").format(sql.Literal(candidate)))
    try:
        with pytest.raises(psycopg.errors.CheckViolation):
            decide(candidate)
        assert conn.execute("SELECT status, fraud_score FROM ledger_entries WHERE payment_id=%s",
                            (candidate,)).fetchone() == ("pending", None)
        assert conn.execute("SELECT status FROM payment_events WHERE payment_id=%s",
                            (candidate,)).fetchall() == [("pending",)]
    finally:
        conn.execute("ALTER TABLE outbox_events DROP CONSTRAINT reject_charge")
    assert decide(candidate, candidate).count("approved") == 1
    assert conn.execute("SELECT count(*) FROM outbox_events WHERE event_type='charge' AND payload->>'paymentId'=%s",
                        (candidate,)).fetchone() == (1,)


def decide_batches(*batches):
    async def run():
        await db.init_pool()
        try:
            return await asyncio.wait_for(asyncio.gather(*(
                db.decide([(pid, "approved", 0.1, None) for pid in batch]) for batch in batches)), 20)
        finally:
            await db.close_pool()

    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        return runner.run(run())


def test_batch_counts_its_own_earlier_approvals_and_ignores_a_repeat(wallet):
    conn, payment = wallet
    first, second, third = (payment(f"{i} minutes", 4000) for i in range(3))
    assert decide_batches([first, second, third, first]) == [["approved", "approved", "blocked", None]]
    jobs = conn.execute("""SELECT payload->>'paymentId' FROM outbox_events
        WHERE event_type='charge' AND payload->>'paymentId'=ANY(%s)""", ([first, second, third],)).fetchall()
    assert sorted(row[0] for row in jobs) == sorted([first, second])


def test_overlapping_batches_in_opposite_orders_decide_each_payment_once(wallet):
    conn, payment = wallet
    ids = [payment(f"{i} seconds", 1) for i in range(40)]
    results = decide_batches(ids, ids[::-1], ids[20:] + ids[:20])
    decided = [status for batch in results for status in batch if status]
    assert decided == ["approved"] * 40
    assert conn.execute("SELECT count(*) FROM outbox_events WHERE event_type='charge' AND payload->>'paymentId'=ANY(%s)",
                        (ids,)).fetchone() == (40,)


def test_one_refused_payment_rolls_back_the_whole_batch(wallet):
    conn, payment = wallet
    good, bad = payment("0 seconds", 1), payment("1 second", 1)
    conn.execute(sql.SQL("""ALTER TABLE outbox_events ADD CONSTRAINT reject_charge
        CHECK (event_type <> 'charge' OR payload->>'paymentId' <> {})""").format(sql.Literal(bad)))
    try:
        with pytest.raises(psycopg.errors.CheckViolation) as refused:
            decide_batches([good, bad])
        assert not db.unavailable(refused.value)
        assert conn.execute("SELECT DISTINCT status FROM ledger_entries WHERE payment_id=ANY(%s)",
                            ([good, bad],)).fetchall() == [("pending",)]
    finally:
        conn.execute("ALTER TABLE outbox_events DROP CONSTRAINT reject_charge")


def test_decision_reads_only_this_senders_payments(wallet):
    """Other senders must not add to the cost, even before the first ANALYZE."""
    conn, payment = wallet
    others = [uuid4() for _ in range(20)]
    for user in others:
        conn.execute("INSERT INTO users(id,email,password_hash) VALUES(%s,%s,'unused')",
                     (user, f"{user}@example.test"))
    conn.execute("""INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,metadata,created_at)
        SELECT gen_random_uuid(),s,%s,1,'payment','{"flow":"v2"}', timestamptz '2026-04-01 12:00:00+00'
        FROM unnest(%s::uuid[]) s, generate_series(1,100)""", (others[0], others[1:]))
    conn.execute("""UPDATE ledger_entries SET status='approved', fraud_score=0.1
                    WHERE sender_id=ANY(%s) AND random()<.5""", (others,))

    def scanned(node):
        rows = node["Actual Rows"] + node.get("Rows Removed by Filter", 0) + node.get("Rows Removed by Join Filter", 0)
        return max([rows, *(scanned(child) for child in node.get("Plans", []))])

    with conn.transaction(force_rollback=True):
        plan = conn.execute("EXPLAIN (ANALYZE, FORMAT JSON) " + db.DECIDE_SQL, {
            "id": payment("0 seconds", 10), "status": "approved", "score": 0.1, "limit": 10000, "parent": None,
        }, prepare=False).fetchone()[0][0]["Plan"]
    assert scanned(plan) < 10
