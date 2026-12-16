-- Immutable schedule revisions and generation provenance; migration creates no punches or approvals.
BEGIN;
SET LOCAL search_path=public,pg_catalog;
-- Serialize installers and reject partially installed or incompatible objects.
SELECT pg_advisory_xact_lock(84725,24);
CREATE TABLE IF NOT EXISTS recurring_schema_version (
  version integer PRIMARY KEY,
  schema_signature text NOT NULL
);
DO $migration$
DECLARE previous_signature text;
actual_signature text;
BEGIN
  SELECT schema_signature INTO previous_signature FROM recurring_schema_version WHERE version=1;
  IF previous_signature IS NULL THEN
CREATE TABLE recurring_schedule_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES employees(id),
  actor_employee_id integer NOT NULL REFERENCES employees(id),
  state text NOT NULL CHECK (state IN ('active','suspended','removed')),
  effective_date date NOT NULL,
  end_date date,
  days smallint[] NOT NULL CHECK (cardinality(days) BETWEEN 1 AND 7 AND days <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  clock_in time without time zone NOT NULL,
  clock_out time without time zone NOT NULL,
  lunch_minutes integer NOT NULL CHECK (lunch_minutes >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR end_date >= effective_date),
  CHECK (clock_out > clock_in AND lunch_minutes*60 < EXTRACT(EPOCH FROM (clock_out-clock_in)))
);
CREATE INDEX recurring_schedule_revisions_employee_idx
  ON recurring_schedule_revisions(employee_id,effective_date DESC,id DESC);
GRANT SELECT, INSERT ON recurring_schedule_revisions TO timeclock_app;
GRANT USAGE, SELECT ON SEQUENCE recurring_schedule_revisions_id_seq TO timeclock_app;
-- Durable generation provenance, independent of mutable/deletable time entries.
ALTER TABLE recurring_schedule_revisions ADD CONSTRAINT recurring_revision_employee_unique UNIQUE(id,employee_id);
CREATE TABLE recurring_generation_days (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES employees(id),
  work_date date NOT NULL,
  revision_id bigint NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('generated','suppressed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(employee_id,work_date),
  FOREIGN KEY(revision_id,employee_id) REFERENCES recurring_schedule_revisions(id,employee_id)
);
CREATE TABLE recurring_generation_entries (
  generation_id bigint NOT NULL REFERENCES recurring_generation_days(id),
  time_entry_id bigint NOT NULL UNIQUE,
  PRIMARY KEY(generation_id,time_entry_id)
);
GRANT SELECT, INSERT ON recurring_generation_days, recurring_generation_entries TO timeclock_app;
GRANT USAGE, SELECT ON SEQUENCE recurring_generation_days_id_seq TO timeclock_app;
-- Operational review queue (not a replacement for immutable generation history).
CREATE TABLE recurring_generation_reviews (
  employee_id integer NOT NULL REFERENCES employees(id),
  work_date date NOT NULL,
  state text NOT NULL CHECK (state IN ('review','blocked','retry','error','skipped','generated')),
  reason text NOT NULL,
  first_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(employee_id,work_date)
);
GRANT SELECT, INSERT, UPDATE ON recurring_generation_reviews TO timeclock_app;
CREATE INDEX recurring_generation_reviews_skipped_idx ON recurring_generation_reviews(last_attempt_at,employee_id,work_date)
  WHERE state='skipped' AND reason IN ('full_day_approved_leave','county_holiday');
CREATE TABLE recurring_generation_scan_cursor (
  employee_id integer PRIMARY KEY REFERENCES employees(id),
  revision_id bigint NOT NULL,
  next_date date NOT NULL
);
GRANT SELECT, INSERT, UPDATE ON recurring_generation_scan_cursor TO timeclock_app;
-- Persist periods of ineligibility across directory reactivation, including
-- status changes through SSO or any administrative route. Boundary days
-- remain reviewable; no automatic punches on either boundary.
CREATE TABLE recurring_employment_gaps (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES employees(id),
  start_date date,
  end_date date,
  CHECK(start_date IS NULL OR end_date IS NULL OR start_date<=end_date)
);
CREATE UNIQUE INDEX recurring_employment_open_gap_idx ON recurring_employment_gaps(employee_id) WHERE end_date IS NULL;
CREATE INDEX recurring_employment_gap_date_idx ON recurring_employment_gaps(employee_id,start_date,end_date);
INSERT INTO recurring_employment_gaps(employee_id,start_date)
  SELECT id,(access_removed_at AT TIME ZONE 'America/New_York')::date FROM employees
  WHERE active IS NOT TRUE OR is_active IS FALSE;
CREATE FUNCTION recurring_record_employment_gap() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $gap$
DECLARE today date := (clock_timestamp() AT TIME ZONE 'America/New_York')::date;
BEGIN
  IF (OLD.active IS TRUE AND OLD.is_active IS NOT FALSE) AND
     NOT (NEW.active IS TRUE AND NEW.is_active IS NOT FALSE) THEN
    INSERT INTO public.recurring_employment_gaps(employee_id,start_date) VALUES(NEW.id,today)
      ON CONFLICT(employee_id) WHERE end_date IS NULL DO NOTHING;
  ELSIF NOT (OLD.active IS TRUE AND OLD.is_active IS NOT FALSE) AND
     (NEW.active IS TRUE AND NEW.is_active IS NOT FALSE) THEN
    UPDATE public.recurring_employment_gaps SET end_date=today WHERE employee_id=NEW.id AND end_date IS NULL;
    IF NOT FOUND THEN
      INSERT INTO public.recurring_employment_gaps(employee_id,start_date,end_date)
      VALUES(NEW.id,(OLD.access_removed_at AT TIME ZONE 'America/New_York')::date,today);
    END IF;
  END IF;
  RETURN NEW;
END $gap$;
CREATE TRIGGER recurring_employment_status AFTER UPDATE OF active,is_active ON employees
  FOR EACH ROW EXECUTE FUNCTION recurring_record_employment_gap();
REVOKE ALL ON FUNCTION recurring_record_employment_gap() FROM PUBLIC;
GRANT SELECT ON recurring_employment_gaps TO timeclock_app;
-- Exact, immutable coverage exceptions. Editing punches, leave, revision or
-- lunch settings invalidates a prior acknowledgement; the generation ledger
-- remains immutable.
CREATE TABLE recurring_coverage_acknowledgments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES employees(id),
  work_date date NOT NULL,
  actor_employee_id integer NOT NULL REFERENCES employees(id),
  facts jsonb NOT NULL,
  reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recurring_coverage_ack_date_idx ON recurring_coverage_acknowledgments(employee_id,work_date,id DESC);
GRANT SELECT, INSERT ON recurring_coverage_acknowledgments TO timeclock_app;
GRANT USAGE, SELECT ON SEQUENCE recurring_coverage_acknowledgments_id_seq TO timeclock_app;
  END IF;
  -- Compare catalog-derived structure and privileges on retries. Do not
  -- silently accept a table that merely has the same name.
  SELECT md5(jsonb_build_object(
    'relations',(SELECT jsonb_agg(jsonb_build_array(c.relname,c.relkind,c.relacl::text) ORDER BY c.relname)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname LIKE 'recurring_%'),
    'columns',(SELECT jsonb_agg(jsonb_build_array(c.relname,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,
      pg_get_expr(d.adbin,d.adrelid)) ORDER BY c.relname,a.attnum)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE n.nspname='public' AND c.relname LIKE 'recurring_%' AND a.attnum>0 AND NOT a.attisdropped),
    'constraints',(SELECT jsonb_agg(jsonb_build_array(c.relname,k.conname,pg_get_constraintdef(k.oid)) ORDER BY c.relname,k.conname)
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname LIKE 'recurring_%'),
    'indexes',(SELECT jsonb_agg(indexdef ORDER BY indexname) FROM pg_indexes WHERE schemaname='public' AND tablename LIKE 'recurring_%'),
    'trigger',(SELECT jsonb_build_array(pg_get_triggerdef(oid),tgenabled) FROM pg_trigger WHERE tgrelid='public.employees'::regclass AND tgname='recurring_employment_status'),
    'function',(SELECT jsonb_build_array(pg_get_functiondef(oid),proacl::text) FROM pg_proc WHERE oid='public.recurring_record_employment_gap()'::regprocedure)
  )::text) INTO actual_signature;
  IF previous_signature IS NULL THEN
    INSERT INTO recurring_schema_version VALUES(1,actual_signature);
  ELSIF previous_signature<>actual_signature THEN
    RAISE EXCEPTION 'Recurring schema differs from recorded migration; refusing retry';
  END IF;
END $migration$;
COMMIT;
