# Fresh public simulator only. Expose no public port or TCP proxy.
FROM postgres:17-alpine
COPY scripts/init.sql scripts/migrations/003_operations.sql scripts/migrations/004_recovery.sql /switch-schema/
COPY infra/railway/initialize.sql /docker-entrypoint-initdb.d/01-switch.sql
