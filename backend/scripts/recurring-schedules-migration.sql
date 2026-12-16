-- Immutable schedule revisions and generation provenance; migration creates no punches or approvals.
BEGIN;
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
CREATE INDEX recurring_generation_reviews_skipped_idx ON recurring_generation_reviews(employee_id,work_date)
  WHERE state='skipped' AND reason IN ('full_day_approved_leave','county_holiday');
CREATE TABLE recurring_generation_scan_cursor (
  employee_id integer PRIMARY KEY REFERENCES employees(id),
  revision_id bigint NOT NULL,
  next_date date NOT NULL
);
GRANT SELECT, INSERT, UPDATE ON recurring_generation_scan_cursor TO timeclock_app;
COMMIT;
