-- The application owns its database, not the cluster. Run only on a fresh volume.
\getenv app_user APP_USER
BEGIN;
CREATE ROLE :"app_user" LOGIN;
SELECT btrim(pg_read_file('/run/secrets/pg_password'), E' \t\r\n') AS app_password \gset
ALTER ROLE :"app_user" PASSWORD :'app_password';
ALTER DATABASE :"DBNAME" OWNER TO :"app_user";
COMMIT;
