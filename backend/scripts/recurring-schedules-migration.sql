-- Immutable schedule revisions and generation provenance; migration creates no punches or approvals.
BEGIN;
SET LOCAL search_path=public,pg_catalog;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='60s';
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
  IF EXISTS(SELECT 1 FROM recurring_schema_version WHERE version<>3) THEN
    RAISE EXCEPTION 'Obsolete recurring draft schema; restore original-schema staging backup and rebuild before deploying revision 3';
  END IF;
  SELECT schema_signature INTO previous_signature FROM recurring_schema_version WHERE version=3;
  IF previous_signature IS NULL THEN
-- No historical approval may be silently selected or removed. The constraint
-- is installed under a bounded table lock and also prevents concurrent duplicates.
BEGIN
  ALTER TABLE pay_period_approvals ADD CONSTRAINT pay_period_approvals_employee_period_unique
    UNIQUE (employee_id,pay_period_start,pay_period_end);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'Duplicate pay-period approvals require audited reconciliation before migration' USING ERRCODE='23505';
END;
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
-- Preserve actual instants for clock punches. Legacy/manual wall times are
-- resolved only when there is exactly one Eastern occurrence. No guessing
-- at repeated or nonexistent civil times.
ALTER TABLE time_entries ADD COLUMN clock_in_instant timestamptz,
  ADD COLUMN clock_out_instant timestamptz;
ALTER TABLE time_change_requests ADD COLUMN requested_clock_in_instant timestamptz,
  ADD COLUMN requested_clock_out_instant timestamptz,
  ADD CONSTRAINT recurring_request_instants_match_wall CHECK (
    (requested_clock_in_instant IS NULL OR (requested_clock_in IS NOT NULL AND requested_clock_in_instant AT TIME ZONE 'America/New_York'=requested_clock_in))
    AND (requested_clock_out_instant IS NULL OR (requested_clock_out IS NOT NULL AND requested_clock_out_instant AT TIME ZONE 'America/New_York'=requested_clock_out)));
-- Historical audit rows remain unchanged when their actual occurrence is unknown.
ALTER TABLE time_entry_audit ADD COLUMN old_clock_in_instant timestamptz,
  ADD COLUMN old_clock_out_instant timestamptz,
  ADD COLUMN new_clock_in_instant timestamptz,
  ADD COLUMN new_clock_out_instant timestamptz;
CREATE FUNCTION recurring_resolved_instant(wall timestamp,verified timestamptz)
RETURNS timestamptz LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $instant$
  SELECT CASE WHEN wall IS NULL THEN NULL
    WHEN verified IS NOT NULL AND verified AT TIME ZONE 'America/New_York'=wall THEN verified
    WHEN (wall AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York'<>wall
      OR (((wall AT TIME ZONE 'America/New_York')-interval '1 hour') AT TIME ZONE 'America/New_York')=wall
      OR (((wall AT TIME ZONE 'America/New_York')+interval '1 hour') AT TIME ZONE 'America/New_York')=wall
      THEN NULL ELSE wall AT TIME ZONE 'America/New_York' END
$instant$;
-- Validate correction requests using the same absolute ordering as time entries.
-- A single independent punch may have either endpoint absent.
CREATE FUNCTION recurring_validate_request_order() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $request$
DECLARE
  original public.time_entries%ROWTYPE;
  in_wall timestamp;
  out_wall timestamp;
  in_actual timestamptz;
  out_actual timestamptz;
BEGIN
  IF NEW.time_entry_id IS NOT NULL THEN
    SELECT * INTO original FROM public.time_entries WHERE id=NEW.time_entry_id
      AND employee_id=NEW.employee_id AND deleted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Original time entry not found or has been deleted' USING ERRCODE='23514'; END IF;
  END IF;
  in_wall:=COALESCE(NEW.requested_clock_in,original.clock_in);
  out_wall:=COALESCE(NEW.requested_clock_out,original.clock_out);
  in_actual:=public.recurring_resolved_instant(in_wall,COALESCE(NEW.requested_clock_in_instant,
    CASE WHEN in_wall=original.clock_in THEN original.clock_in_instant END));
  out_actual:=public.recurring_resolved_instant(out_wall,COALESCE(NEW.requested_clock_out_instant,
    CASE WHEN out_wall=original.clock_out THEN original.clock_out_instant END));
  IF (in_wall IS NOT NULL AND in_actual IS NULL) OR (out_wall IS NOT NULL AND out_actual IS NULL) THEN
    RAISE EXCEPTION 'Correction requires verified Eastern punch times' USING ERRCODE='23514';
  END IF;
  IF in_actual IS NOT NULL AND out_actual IS NOT NULL AND out_actual<=in_actual THEN
    RAISE EXCEPTION 'Clock out must be after clock in' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $request$;
DROP TRIGGER IF EXISTS trg_validate_time_change_request_order ON time_change_requests;
CREATE TRIGGER recurring_validate_request_order BEFORE INSERT OR UPDATE OF requested_clock_in,requested_clock_out,requested_clock_in_instant,requested_clock_out_instant,time_entry_id ON time_change_requests
  FOR EACH ROW EXECUTE FUNCTION recurring_validate_request_order();
CREATE FUNCTION recurring_clear_stale_punch_instants() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $clear$
BEGIN
  IF NEW.clock_in IS DISTINCT FROM OLD.clock_in AND NEW.clock_in_instant IS NOT DISTINCT FROM OLD.clock_in_instant THEN NEW.clock_in_instant=NULL; END IF;
  IF NEW.clock_out IS DISTINCT FROM OLD.clock_out AND NEW.clock_out_instant IS NOT DISTINCT FROM OLD.clock_out_instant THEN NEW.clock_out_instant=NULL; END IF;
  RETURN NEW;
END $clear$;
CREATE TRIGGER recurring_clear_stale_instants BEFORE UPDATE ON time_entries FOR EACH ROW EXECUTE FUNCTION recurring_clear_stale_punch_instants();
ALTER TABLE time_entries ADD CONSTRAINT recurring_punch_instants_match_wall CHECK (
  (clock_in_instant IS NULL OR clock_in_instant AT TIME ZONE 'America/New_York'=clock_in)
  AND (clock_out_instant IS NULL OR (clock_out IS NOT NULL AND clock_out_instant AT TIME ZONE 'America/New_York'=clock_out)));
-- Known instants govern order and overlap; legacy unresolved endpoints
-- retain wall ordering and are separately blocked from payable output.
ALTER TABLE time_entries DROP CONSTRAINT IF EXISTS time_entries_clock_order_check;
ALTER TABLE time_entries ADD CONSTRAINT time_entries_clock_order_check CHECK (
  deleted_at IS NOT NULL OR clock_out IS NULL OR
  CASE WHEN recurring_resolved_instant(clock_in,clock_in_instant) IS NOT NULL AND recurring_resolved_instant(clock_out,clock_out_instant) IS NOT NULL
    THEN recurring_resolved_instant(clock_out,clock_out_instant)>recurring_resolved_instant(clock_in,clock_in_instant)
    ELSE clock_out>clock_in END);
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE time_entries DROP CONSTRAINT IF EXISTS time_entries_no_active_overlap;
ALTER TABLE time_entries ADD CONSTRAINT time_entries_no_active_overlap
  EXCLUDE USING gist (employee_id WITH =,
     tstzrange(recurring_resolved_instant(clock_in,clock_in_instant),
       COALESCE(recurring_resolved_instant(clock_out,clock_out_instant),(clock_in::date+interval '1 day') AT TIME ZONE 'America/New_York'),'[)') WITH &&)
  WHERE (deleted_at IS NULL AND recurring_resolved_instant(clock_in,clock_in_instant) IS NOT NULL
    AND (clock_out IS NULL OR recurring_resolved_instant(clock_out,clock_out_instant) IS NOT NULL))
  DEFERRABLE INITIALLY DEFERRED;
-- Append-only relevant-input change history blocks A->B->A acknowledgement
-- resurrection. Date ranges handle effective-dated configuration changes.
CREATE TABLE recurring_coverage_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES employees(id),
  starts_on date NOT NULL,
  ends_on date,
  CHECK(ends_on IS NULL OR ends_on>=starts_on)
);
CREATE INDEX recurring_coverage_changes_lookup ON recurring_coverage_changes(employee_id,starts_on,ends_on);
GRANT SELECT ON recurring_coverage_changes TO timeclock_app;
CREATE FUNCTION recurring_record_coverage_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $change$
DECLARE facts jsonb; d date; e integer;
BEGIN
  IF TG_OP='UPDATE' AND to_jsonb(NEW)=to_jsonb(OLD) THEN RETURN NEW; END IF;
  FOR facts IN SELECT value FROM jsonb_array_elements(jsonb_build_array(CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END,CASE WHEN TG_OP='DELETE' THEN NULL ELSE to_jsonb(NEW) END)) LOOP
    IF facts IS NULL OR facts='null'::jsonb THEN CONTINUE; END IF;
    e=(facts->>'employee_id')::integer;
    d=COALESCE((facts->>TG_ARGV[0])::date,'-infinity'::date);
    INSERT INTO public.recurring_coverage_changes(employee_id,starts_on,ends_on)
      VALUES(e,d,CASE WHEN TG_ARGV[1]='day' THEN d ELSE NULL END);
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $change$;
REVOKE ALL ON FUNCTION recurring_record_coverage_change() FROM PUBLIC;
CREATE TRIGGER recurring_coverage_punch_change AFTER INSERT OR UPDATE OR DELETE ON time_entries FOR EACH ROW EXECUTE FUNCTION recurring_record_coverage_change('clock_in','day');
CREATE TRIGGER recurring_coverage_leave_change AFTER INSERT OR UPDATE OR DELETE ON leave_entries FOR EACH ROW EXECUTE FUNCTION recurring_record_coverage_change('leave_date','day');
CREATE TRIGGER recurring_coverage_waiver_change AFTER INSERT OR UPDATE OR DELETE ON forced_lunch_waivers FOR EACH ROW EXECUTE FUNCTION recurring_record_coverage_change('work_date','day');
CREATE TRIGGER recurring_coverage_lunch_change AFTER INSERT OR UPDATE OR DELETE ON forced_lunch_setting_history FOR EACH ROW EXECUTE FUNCTION recurring_record_coverage_change('effective_date','range');
CREATE TRIGGER recurring_coverage_schedule_change AFTER INSERT OR UPDATE OR DELETE ON recurring_schedule_revisions FOR EACH ROW EXECUTE FUNCTION recurring_record_coverage_change('effective_date','range');
CREATE TRIGGER recurring_coverage_employment_change AFTER INSERT OR UPDATE OR DELETE ON recurring_employment_gaps FOR EACH ROW EXECUTE FUNCTION recurring_record_coverage_change('start_date','range');
-- End incompatible assignments in the same transaction as organizational changes.
CREATE FUNCTION recurring_end_obsolete_assignments() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $assign$
BEGIN
 IF NEW.department_id IS DISTINCT FROM OLD.department_id OR (OLD.active AND NOT NEW.active) THEN
   UPDATE public.supervisor_employee_assignments SET active=false,ended_at=now()
     WHERE active AND (employee_id=NEW.id OR supervisor_employee_id=NEW.id)
       AND (NOT NEW.active OR department_id IS DISTINCT FROM NEW.department_id);
 END IF;
 RETURN NEW;
END $assign$;
REVOKE ALL ON FUNCTION recurring_end_obsolete_assignments() FROM PUBLIC;
CREATE TRIGGER recurring_end_obsolete_assignments AFTER UPDATE OF department_id,active ON employees
 FOR EACH ROW EXECUTE FUNCTION recurring_end_obsolete_assignments();
UPDATE supervisor_employee_assignments sea SET active=false,ended_at=now()
 WHERE sea.active AND NOT EXISTS(SELECT 1 FROM employees e JOIN employees s ON s.id=sea.supervisor_employee_id
 WHERE e.id=sea.employee_id AND e.active AND s.active AND e.department_id=sea.department_id AND s.department_id=sea.department_id);

CREATE FUNCTION recurring_schema_signature() RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $signature$
SELECT md5(jsonb_build_object(
    'relations',(SELECT jsonb_agg(jsonb_build_array(c.relname,c.relkind,c.relacl::text) ORDER BY c.relname)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND (c.relname LIKE 'recurring_%' OR c.relname IN ('time_entries','time_change_requests','time_entry_audit'))),
    'columns',(SELECT jsonb_agg(jsonb_build_array(c.relname,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,
      pg_get_expr(d.adbin,d.adrelid)) ORDER BY c.relname,a.attnum)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE n.nspname='public' AND (c.relname LIKE 'recurring_%' OR c.relname IN ('time_entries','time_change_requests','time_entry_audit')) AND a.attnum>0 AND NOT a.attisdropped),
    'constraints',(SELECT jsonb_agg(jsonb_build_array(c.relname,k.conname,pg_get_constraintdef(k.oid)) ORDER BY c.relname,k.conname)
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND (c.relname LIKE 'recurring_%' OR c.relname IN ('time_entries','time_change_requests','time_entry_audit')
        OR (c.relname='pay_period_approvals' AND k.conname='pay_period_approvals_employee_period_unique'))),
    'indexes',(SELECT jsonb_agg(indexdef ORDER BY indexname) FROM pg_indexes WHERE schemaname='public' AND tablename LIKE 'recurring_%'),
    'triggers',(SELECT jsonb_agg(jsonb_build_array(tgname,pg_get_triggerdef(oid),tgenabled) ORDER BY tgname) FROM pg_trigger WHERE tgname LIKE 'recurring_%'),
    'functions',(SELECT jsonb_agg(jsonb_build_array(proname,pg_get_functiondef(p.oid),proacl::text) ORDER BY proname) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND proname LIKE 'recurring_%')
  )::text);
$signature$;
GRANT SELECT ON recurring_schema_version TO timeclock_app;
CREATE FUNCTION recurring_schema_ready() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $ready$
 SELECT COALESCE((SELECT schema_signature=public.recurring_schema_signature() FROM public.recurring_schema_version WHERE version=3),false)
   AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.pay_period_approvals'::regclass
      AND conname='pay_period_approvals_employee_period_unique' AND contype='u' AND convalidated AND NOT condeferrable
      AND pg_get_constraintdef(oid)='UNIQUE (employee_id, pay_period_start, pay_period_end)')
   AND (has_table_privilege(current_user,'public.time_entries','SELECT') AND has_table_privilege(current_user,'public.time_entries','INSERT') AND has_table_privilege(current_user,'public.time_entries','UPDATE'))
   AND (has_table_privilege(current_user,'public.recurring_generation_days','SELECT') AND has_table_privilege(current_user,'public.recurring_generation_days','INSERT'))
   AND (has_table_privilege(current_user,'public.recurring_generation_entries','SELECT') AND has_table_privilege(current_user,'public.recurring_generation_entries','INSERT'))
   AND (has_table_privilege(current_user,'public.recurring_coverage_acknowledgments','SELECT') AND has_table_privilege(current_user,'public.recurring_coverage_acknowledgments','INSERT'))
   AND (has_table_privilege(current_user,'public.recurring_coverage_changes','SELECT'))
   AND (has_table_privilege(current_user,'public.recurring_employment_gaps','SELECT'))
   AND (has_table_privilege(current_user,'public.recurring_schedule_revisions','SELECT') AND has_table_privilege(current_user,'public.recurring_schedule_revisions','INSERT'))
   AND (has_table_privilege(current_user,'public.recurring_generation_reviews','SELECT') AND has_table_privilege(current_user,'public.recurring_generation_reviews','INSERT') AND has_table_privilege(current_user,'public.recurring_generation_reviews','UPDATE'))
   -- Mirror the existing-workflow matrix in recurring-production-preflight.sql.
   AND has_schema_privilege(current_user,'public','USAGE')
   AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['employees','pay_period_approvals','time_entries','leave_entries','time_change_requests',
      'forced_lunch_setting_history','forced_lunch_waiver_requests','forced_lunch_waivers','weekly_hours_cap_history','weekly_cap_extra_hours',
      'settings','timeclock_audit_log','time_entry_audit','department_heads','supervisor_employee_assignments',
      'departments','portal_directory_sync_log','time_punch_metadata','weekly_cap_extra_hours_audit','correction_requests']) AS required(name)
       WHERE NOT has_table_privilege(current_user,'public.'||required.name,'SELECT'))
   AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['employees','department_heads','supervisor_employee_assignments','pay_period_approvals','time_entries',
      'time_change_requests','leave_entries','forced_lunch_setting_history','forced_lunch_waiver_requests','forced_lunch_waivers',
      'weekly_hours_cap_history','weekly_cap_extra_hours','settings','departments','portal_directory_sync_log']) AS required(name)
       WHERE NOT has_table_privilege(current_user,'public.'||required.name,'UPDATE'))
   AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['employees','department_heads','supervisor_employee_assignments','pay_period_approvals','time_entries',
      'time_change_requests','leave_entries','forced_lunch_setting_history','forced_lunch_waiver_requests','forced_lunch_waivers',
      'weekly_hours_cap_history','weekly_cap_extra_hours','settings','departments','portal_directory_sync_log',
      'timeclock_audit_log','time_entry_audit','time_punch_metadata','weekly_cap_extra_hours_audit','correction_requests']) AS required(name)
       WHERE NOT has_table_privilege(current_user,'public.'||required.name,'INSERT'))
   AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['employees_id_seq','department_heads_id_seq','supervisor_employee_assignments_id_seq','pay_period_approvals_id_seq','time_entries_id_seq',
      'time_change_requests_id_seq','leave_entries_id_seq','forced_lunch_setting_history_id_seq','forced_lunch_waiver_requests_id_seq','forced_lunch_waivers_id_seq',
      'weekly_hours_cap_history_id_seq','departments_id_seq','portal_directory_sync_log_id_seq','timeclock_audit_log_id_seq','time_entry_audit_id_seq',
      'time_punch_metadata_id_seq','weekly_cap_extra_hours_audit_id_seq','correction_requests_id_seq']) AS required(name)
       WHERE NOT has_sequence_privilege(current_user,'public.'||required.name,'USAGE'))
   AND NOT has_table_privilege(current_user,'public.time_entries','DELETE,TRUNCATE')
   AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['timeclock_audit_log','time_entry_audit','time_punch_metadata','weekly_cap_extra_hours_audit']) AS immutable(name)
       WHERE has_any_column_privilege(current_user,'public.'||immutable.name,'UPDATE')
          OR has_table_privilege(current_user,'public.'||immutable.name,'DELETE,TRUNCATE'))
   AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['recurring_schedule_revisions','recurring_generation_days',
       'recurring_generation_entries','recurring_coverage_acknowledgments','recurring_employment_gaps',
       'recurring_coverage_changes','recurring_schema_version']) AS immutable(name)
       WHERE has_any_column_privilege(current_user,'public.'||immutable.name,'UPDATE')
          OR has_table_privilege(current_user,'public.'||immutable.name,'DELETE,TRUNCATE'))
   AND has_sequence_privilege(current_user,'public.recurring_schedule_revisions_id_seq','USAGE')
   AND has_sequence_privilege(current_user,'public.recurring_generation_days_id_seq','USAGE')
   AND has_sequence_privilege(current_user,'public.recurring_coverage_acknowledgments_id_seq','USAGE')
   AND (has_table_privilege(current_user,'public.recurring_generation_scan_cursor','SELECT') AND has_table_privilege(current_user,'public.recurring_generation_scan_cursor','INSERT') AND has_table_privilege(current_user,'public.recurring_generation_scan_cursor','UPDATE'));
$ready$;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.pay_period_approvals'::regclass
      AND conname='pay_period_approvals_employee_period_unique' AND contype='u' AND convalidated AND NOT condeferrable
      AND pg_get_constraintdef(oid)='UNIQUE (employee_id, pay_period_start, pay_period_end)') THEN
    RAISE EXCEPTION 'Payroll approval uniqueness constraint missing or incompatible; do not deploy';
  END IF;
  SELECT public.recurring_schema_signature() INTO actual_signature;
  IF previous_signature IS NULL THEN
    INSERT INTO recurring_schema_version VALUES(3,actual_signature);
  ELSIF previous_signature<>actual_signature THEN
    RAISE EXCEPTION 'Recurring schema differs from recorded migration; refusing retry';
  END IF;
END $migration$;
COMMIT;
