"""Compare the actual fraud decision query with and without its sender/time index."""

import os
from pathlib import Path
from uuid import uuid4

import psycopg
from psycopg import sql

from src.services.db import HOURLY_LIMIT_SQL

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


def seed(conn):
    for name in ("init.sql", "migrations/003_operations.sql"):
        conn.execute((SCRIPTS / name).read_text(encoding="utf-8"))
    payer, peer, candidate = uuid4(), uuid4(), uuid4()
    for user in (payer, peer):
        conn.execute("INSERT INTO users(id,email,password_hash) VALUES(%s,%s,'unused')",
                     (user, f"{user}@example.test"))
        conn.execute("INSERT INTO wallets(user_id) VALUES(%s)", (user,))
    # One payment a minute from the payer. The other sender has a recent burst.
    conn.execute("""
        INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,metadata,created_at)
        SELECT gen_random_uuid(), CASE WHEN i<=50000 THEN %s::uuid ELSE %s::uuid END,
               CASE WHEN i<=50000 THEN %s::uuid ELSE %s::uuid END, 1,'payment','settled','{"flow":"v2"}',
               timestamptz '2026-04-01 12:00+00' - CASE WHEN i<=50000 THEN (i-1)*interval '1 minute'
               ELSE (i-50001)*interval '50 milliseconds' END
        FROM generate_series(1,100000) i""", (payer, peer, peer, payer))
    conn.execute("""INSERT INTO settlements(payment_id,sender_id,recipient_id,amount,settled_at)
                    SELECT payment_id,sender_id,recipient_id,amount,created_at FROM ledger_entries""")
    conn.execute((SCRIPTS / "migrations/004_recovery.sql").read_text(encoding="utf-8"))
    conn.execute("""INSERT INTO ledger_entries(payment_id,sender_id,recipient_id,amount,type,status,metadata,created_at)
                    VALUES(%s,%s,%s,1,'payment','pending','{"flow":"v2"}',timestamptz '2026-04-01 12:00+00')""",
                 (candidate, payer, peer))
    conn.execute("VACUUM (ANALYZE) ledger_entries")
    return candidate


def scans(node):
    if "Index Name" in node or node["Node Type"] == "Seq Scan":
        yield node.get("Index Name", node.get("Relation Name")), node["Actual Rows"]
    for child in node.get("Plans", []):
        yield from scans(child)


def measure(conn, candidate, indexed):
    # Sixty existing dollars and the candidate dollar occupy the same hour.
    for limit, expected in ((60, True), (61, False)):
        args = {"id": candidate, "limit": limit}
        blocked = conn.execute(HOURLY_LIMIT_SQL, args).fetchone() is not None
        if blocked != expected:
            raise AssertionError(f"Unexpected decision at limit {limit}")
        result = conn.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + HOURLY_LIMIT_SQL, args)
        plan = result.fetchone()[0][0]
        root = plan["Plan"]
        print({"indexed": indexed, "limit": limit, "blocked": blocked, "executionMs": plan["Execution Time"],
               "sharedBlocks": root["Shared Hit Blocks"] + root["Shared Read Blocks"], "scans": list(scans(root))})


def main():
    if not os.getenv("TEST_DATABASE_URL"):
        raise SystemExit("Set TEST_DATABASE_URL to a disposable PostgreSQL database")
    schema = sql.Identifier("hourly_plan_" + uuid4().hex)
    with psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True) as conn:
        print("PostgreSQL", conn.execute("SHOW server_version").fetchone()[0])
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(schema))
        try:
            conn.execute(sql.SQL("SET search_path TO {}").format(schema))
            candidate = seed(conn)
            with conn.transaction(force_rollback=True):
                conn.execute(sql.SQL("DROP INDEX {}.hourly_sender_payments").format(schema))
                measure(conn, candidate, indexed=False)
            measure(conn, candidate, indexed=True)
        finally:
            conn.rollback()
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(schema))


if __name__ == "__main__":
    main()
