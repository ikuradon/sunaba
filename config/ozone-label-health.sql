-- Apply as a DB administrator to the ozone database after Ozone has migrated it.
BEGIN;

DO $roles$
BEGIN
  IF current_database() <> 'ozone' THEN
    RAISE EXCEPTION 'Install the label health probe in the ozone database';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sunaba_ozone_health_owner') THEN
    CREATE ROLE sunaba_ozone_health_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sunaba_ozone_health_reader') THEN
    CREATE ROLE sunaba_ozone_health_reader LOGIN CONNECTION LIMIT 2;
  END IF;
END;
$roles$;

GRANT pg_read_all_stats TO sunaba_ozone_health_owner;
GRANT USAGE ON SCHEMA public TO sunaba_ozone_health_owner;
GRANT SELECT (id) ON public.label TO sunaba_ozone_health_owner;
GRANT CONNECT ON DATABASE ozone TO sunaba_ozone_health_reader;
ALTER ROLE sunaba_ozone_health_reader SET default_transaction_read_only TO on;

CREATE SCHEMA IF NOT EXISTS sunaba_ozone_health AUTHORIZATION sunaba_ozone_health_owner;
REVOKE ALL ON SCHEMA sunaba_ozone_health FROM PUBLIC;
GRANT USAGE ON SCHEMA sunaba_ozone_health TO sunaba_ozone_health_reader;

CREATE OR REPLACE FUNCTION sunaba_ozone_health.status()
RETURNS TABLE (ozone_latest_seq bigint, listen_connected boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $probe$
  SELECT (SELECT coalesce(max(id), 0)::bigint FROM public.label),
    CASE
      WHEN current_setting('track_activities') = 'off'
        OR NOT pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') THEN NULL
      ELSE EXISTS (
        SELECT 1 FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database()
          AND usename = 'postgres'  -- The OZONE_DB_POSTGRES_URL user in all three profiles.
          AND backend_type = 'client backend'
          AND state = 'idle'
          AND query ~* '^[[:space:]]*LISTEN[[:space:]]+label_channel[[:space:];]*$'
      )
    END;
$probe$;
ALTER FUNCTION sunaba_ozone_health.status() OWNER TO sunaba_ozone_health_owner;
REVOKE ALL ON FUNCTION sunaba_ozone_health.status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sunaba_ozone_health.status() TO sunaba_ozone_health_reader;

COMMIT;
