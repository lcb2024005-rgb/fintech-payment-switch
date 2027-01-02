-- Runs once on an empty volume, after the migrations. psql reads the passwords
-- from its environment, so they never appear in arguments or this file.
\getenv gateway GATEWAY_DB_PASSWORD
\getenv fraud FRAUD_DB_PASSWORD
\getenv ledger LEDGER_DB_PASSWORD
CREATE ROLE gateway_login LOGIN PASSWORD :'gateway' IN ROLE switch_gateway;
CREATE ROLE fraud_login LOGIN PASSWORD :'fraud' IN ROLE switch_fraud;
CREATE ROLE ledger_login LOGIN PASSWORD :'ledger' IN ROLE switch_ledger;
