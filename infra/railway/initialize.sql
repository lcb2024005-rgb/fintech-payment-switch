-- The API and both consumers share an application login without superuser rights.
\set ON_ERROR_STOP on
\getenv app_password APP_PASSWORD
CREATE ROLE switch_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CREATE, USAGE ON SCHEMA public TO switch_app;
SET ROLE switch_app;
\i /switch-schema/init.sql
\i /switch-schema/003_operations.sql
\i /switch-schema/004_recovery.sql
\i /switch-schema/005_chargebacks.sql
