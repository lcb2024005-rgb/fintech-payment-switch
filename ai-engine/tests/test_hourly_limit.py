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
            for name in ("init.sql", "migrations/003_operations.sql", "migrations/004_recovery.sql"):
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
        conn.execute("INSERT INTO wallets(user_id,balance) VALUES(%s,100000)", (user,))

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
