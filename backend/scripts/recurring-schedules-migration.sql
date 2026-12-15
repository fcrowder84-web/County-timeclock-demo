-- Phase 1: immutable schedule revisions only; no time entries or approvals.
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
  ON recurring_schedule_revisions(employee_id,id DESC);
GRANT SELECT, INSERT ON recurring_schedule_revisions TO timeclock_app;
GRANT USAGE, SELECT ON SEQUENCE recurring_schedule_revisions_id_seq TO timeclock_app;
COMMIT;
