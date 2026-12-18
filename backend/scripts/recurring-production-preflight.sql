-- Read-only schema, privilege and duplicate approval key validation. No credentials are read.
-- Execute as the existing database owner, with psql -v ON_ERROR_STOP=1.
BEGIN READ ONLY;
SET LOCAL statement_timeout='10s';
DO $$
DECLARE
  t text;
  missing text;
  required_tables text[] := ARRAY['employees','pay_period_approvals','time_entries','leave_entries','time_change_requests',
      'forced_lunch_setting_history','forced_lunch_waiver_requests','forced_lunch_waivers','weekly_hours_cap_history','weekly_cap_extra_hours',
      'settings','timeclock_audit_log','time_entry_audit','department_heads','supervisor_employee_assignments',
      'departments','portal_directory_sync_log','time_punch_metadata','weekly_cap_extra_hours_audit','correction_requests'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='timeclock_app') THEN
    RAISE EXCEPTION 'Missing timeclock_app role';
  END IF;
  FOREACH t IN ARRAY required_tables LOOP
    IF to_regclass('public.'||t) IS NULL THEN RAISE EXCEPTION 'Missing table: %',t; END IF;
    IF NOT has_table_privilege('timeclock_app','public.'||t,'SELECT') THEN RAISE EXCEPTION 'App role cannot read %',t; END IF;
  END LOOP;
  IF NOT has_schema_privilege('timeclock_app','public','USAGE') THEN
    RAISE EXCEPTION 'App role cannot access public schema';
  END IF;
  FOREACH t IN ARRAY ARRAY['employees','department_heads','supervisor_employee_assignments','pay_period_approvals','time_entries',
      'time_change_requests','leave_entries','forced_lunch_setting_history','forced_lunch_waiver_requests','forced_lunch_waivers',
      'weekly_hours_cap_history','weekly_cap_extra_hours','settings','departments','portal_directory_sync_log'] LOOP
    IF NOT has_table_privilege('timeclock_app','public.'||t,'UPDATE') THEN RAISE EXCEPTION 'App role cannot acquire row lock on %',t; END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['employees','department_heads','supervisor_employee_assignments','pay_period_approvals','time_entries',
      'time_change_requests','leave_entries','forced_lunch_setting_history','forced_lunch_waiver_requests','forced_lunch_waivers',
      'weekly_hours_cap_history','weekly_cap_extra_hours','settings','departments','portal_directory_sync_log',
      'timeclock_audit_log','time_entry_audit','time_punch_metadata','weekly_cap_extra_hours_audit','correction_requests'] LOOP
    IF NOT has_table_privilege('timeclock_app','public.'||t,'INSERT') THEN RAISE EXCEPTION 'App role cannot insert into %',t; END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['employees_id_seq','department_heads_id_seq','supervisor_employee_assignments_id_seq','pay_period_approvals_id_seq','time_entries_id_seq',
      'time_change_requests_id_seq','leave_entries_id_seq','forced_lunch_setting_history_id_seq','forced_lunch_waiver_requests_id_seq','forced_lunch_waivers_id_seq',
      'weekly_hours_cap_history_id_seq','departments_id_seq','portal_directory_sync_log_id_seq','timeclock_audit_log_id_seq','time_entry_audit_id_seq',
      'time_punch_metadata_id_seq','weekly_cap_extra_hours_audit_id_seq','correction_requests_id_seq'] LOOP
    IF NOT has_sequence_privilege('timeclock_app','public.'||t,'USAGE') THEN RAISE EXCEPTION 'App role cannot allocate IDs on %',t; END IF;
  END LOOP;
  IF has_table_privilege('timeclock_app','public.time_entries','DELETE,TRUNCATE') THEN RAISE EXCEPTION 'App role unexpectedly has physical DELETE or TRUNCATE on time_entries'; END IF;
  FOREACH t IN ARRAY ARRAY['timeclock_audit_log','time_entry_audit','time_punch_metadata','weekly_cap_extra_hours_audit'] LOOP
    IF has_any_column_privilege('timeclock_app','public.'||t,'UPDATE') OR has_table_privilege('timeclock_app','public.'||t,'DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'Audit history not append-only: %',t;
    END IF;
  END LOOP;
  SELECT string_agg(v.table_name||'.'||v.column_name,', ') INTO missing
  FROM (VALUES
    ('employees','id','integer'),('employees','active','boolean'),('employees','is_active','boolean'),
    ('employees','department_id','integer'),('employees','access_removed_at','timestamp with time zone'),('employees','weekly_hours_cap','numeric'),
    ('time_entries','id','integer'),('time_entries','clock_in','timestamp without time zone'),
    ('time_entries','clock_out','timestamp without time zone'),('time_entries','deleted_at','timestamp with time zone'),
    ('time_entries','pending_clock_in','timestamp without time zone'),('time_entries','pending_clock_out','timestamp without time zone'),
    ('time_entries','notes','text'),('time_entries','status','text'),('time_entries','deletion_reason','text'),
    ('time_entries','deleted_by_employee_id','integer'),('time_change_requests','id','integer'),
    ('time_change_requests','requested_clock_in','timestamp without time zone'),('time_change_requests','requested_clock_out','timestamp without time zone'),
    ('leave_entries','quarter_hours','integer'),('leave_entries','leave_date','date'),
    ('timeclock_audit_log','actor_employee_id','integer'),('timeclock_audit_log','details','jsonb'),
    ('pay_period_approvals','pay_period_start','date'),('pay_period_approvals','pay_period_end','date'),
    ('pay_period_approvals','supervisor_override_reason','text'),('forced_lunch_setting_history','effective_date','date'),
    ('weekly_hours_cap_history','effective_date','date'),('weekly_cap_extra_hours','extra_hours','numeric')
  ) v(table_name,column_name,data_type)
  WHERE NOT EXISTS(SELECT 1 FROM information_schema.columns c WHERE c.table_schema='public'
    AND c.table_name=v.table_name AND c.column_name=v.column_name AND c.data_type=v.data_type);
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'Missing or incompatible columns: %',missing; END IF;
  IF EXISTS (SELECT 1 FROM public.pay_period_approvals
      GROUP BY employee_id,pay_period_start,pay_period_end HAVING count(*)>1) THEN
    RAISE EXCEPTION 'Duplicate pay-period approvals require audited reconciliation before migration' USING ERRCODE='23505';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='timeclock_audit_log' AND column_name='actor_employee_id' AND is_nullable='YES') THEN
    RAISE EXCEPTION 'System generation audit requires nullable actor_employee_id';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.time_entries'::regclass AND conname='time_entries_no_active_overlap' AND contype='x') THEN
    RAISE EXCEPTION 'Existing overlap protection missing';
  END IF;
  IF to_regclass('public.idx_time_entries_one_active_open_per_employee_day') IS NULL THEN RAISE EXCEPTION 'Existing daily open-punch protection missing'; END IF;
  IF (SELECT value FROM public.settings WHERE key='pay_period_length_days') IS DISTINCT FROM '14' THEN
    RAISE EXCEPTION 'Expected two-week payroll period';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.settings WHERE key='pay_period_start_date' AND value::date IS NOT NULL) THEN
    RAISE EXCEPTION 'Pay-period anchor missing';
  END IF;
  RAISE NOTICE 'Recurring timecard schema and existing app role preflight passed';
END $$;
ROLLBACK;
