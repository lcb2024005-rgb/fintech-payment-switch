"""Time the two database calls per fraud delivery against disposable PostgreSQL."""
import asyncio
import json
import os
from decimal import Decimal
from pathlib import Path
from statistics import mean
from time import perf_counter
from unittest.mock import patch
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

from src.config import settings
from src.services import db

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
SENDERS = 64
ROUNDS = 128


def seed(conn):
    for name in ("init.sql", "migrations/003_operations.sql", "migrations/004_recovery.sql",
                 "migrations/005_chargebacks.sql"):
        conn.execute((SCRIPTS / name).read_text(encoding="utf-8"))
    senders, recipient = [uuid4() for _ in range(SENDERS)], uuid4()
    accounts = senders + [recipient]
    conn.execute("""INSERT INTO users(id,email,password_hash)
        SELECT id,id::text||'@example.test','unused' FROM unnest(%s::uuid[]) id""", (accounts,))
    conn.execute("""WITH funded AS (
        INSERT INTO wallets(user_id,balance) SELECT id,100 FROM unnest(%s::uuid[]) id RETURNING user_id,balance
        ) INSERT INTO ledger_entries(payment_id,recipient_id,amount,type,status)
          SELECT gen_random_uuid(),user_id,balance,'topup','completed' FROM funded""", (accounts,))
    rows = [(str(uuid4()), sender, recipient, i) for i in range(ROUNDS + 1) for sender in senders]
    with conn.cursor() as cur:
        cur.executemany("""INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,metadata,created_at)
            VALUES(%s,%s,%s,0.50,'payment','pending','{"flow":"v2","provider":"simulated"}',
                   timestamptz '2026-04-01 12:00+00' + %s::int * interval '300 milliseconds')""", rows)
    conn.execute("ANALYZE ledger_entries")
    return [row[0] for row in rows]


async def measure(ids):
    read_ms, write_ms = [], []

    async def worker(payments):
        for payment in payments:
            start = perf_counter()
            item = await db.pending_payment(payment)
            loaded = perf_counter()
            if not item or item.amount != .5:
                raise AssertionError("Missing canonical payment")
            decision = await db.update_transaction_status(payment, "approved", .1)
            end = perf_counter()
            if decision != "approved":
                raise AssertionError("Unexpected decision")
            read_ms.append(1000 * (loaded - start))
            write_ms.append(1000 * (end - loaded))

    await db.init_pool()
    try:
        # Warm both connections and approve one prior payment for each sender.
        warmup, measured = ids[:SENDERS], ids[SENDERS:]
        await asyncio.gather(worker(warmup[::2]), worker(warmup[1::2]))
        read_ms.clear()
        write_ms.clear()
        start = perf_counter()
        await asyncio.gather(worker(measured[::2]), worker(measured[1::2]))
        elapsed = perf_counter() - start
        if await db.update_transaction_status(ids[-1], "approved", .1) is not None:
            raise AssertionError("Duplicate decision accepted")
    finally:
        await db.close_pool()
    return {"decisions": len(read_ms), "seconds": round(elapsed, 3),
            "decisionsPerSecond": round(len(read_ms) / elapsed, 2),
            "meanLookupMs": round(mean(read_ms), 3), "meanCommitMs": round(mean(write_ms), 3)}


def main():
    url = os.environ.get("TEST_DATABASE_URL")
    if not url:
        raise SystemExit("Set TEST_DATABASE_URL to a disposable PostgreSQL database")
    schema = "decision_" + uuid4().hex
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            conn.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
            ids = seed(conn)
            with patch.object(settings, "database_url", make_conninfo(url, options=f"-csearch_path={schema}")), \
                 patch.object(settings, "hourly_send_limit", Decimal("10000")), \
                 asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as loop:
                result = loop.run(measure(ids))
            jobs = conn.execute("""SELECT e.payload->>'paymentId' FROM outbox_events e
                                   JOIN ledger_entries p ON p.payment_id=(e.payload->>'paymentId')::uuid
                                   WHERE e.event_type='charge' AND e.status='pending' AND p.status='approved'""").fetchall()
            if sorted(row[0] for row in jobs) != sorted(ids):
                raise AssertionError("Expected exactly one pending charge per payment")
            print(json.dumps({**result, "verifiedJobs": len(jobs), "postgres": conn.info.server_version}))
        finally:
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


if __name__ == "__main__":
    main()
