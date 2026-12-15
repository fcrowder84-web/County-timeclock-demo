# Recurring timecards — draft

This branch adds schedule management, read-only previews, a transactional generation job, durable provenance and payroll conflict checks. **Do not merge, deploy or enable the job until the production schema and existing mutation paths have been validated.** The environment switch defaults to false. No production database or records have been modified.

## Management
App Admin permission plus existing employee scope is required. Settings links to Recurring Timecards. Each change creates an immutable dated revision with employee, actor, workdays (Monday=1 through Sunday=7), start/end time, unpaid lunch, effective date, optional end date, and state. Save/activate, suspend, resume and remove are supported. Removed schedules retain history. An optimistic revision check and employee row lock prevent lost concurrent edits; the revision and audit entry commit together. Nobody is enrolled by default.

Future-effective, same-day schedules are supported. Preview shows nominal hours before payroll caps. Select the highest revision ID whose effective date is on or before a work date; never fall back to older active revisions when the selected revision is suspended, removed or expired.

## Generation
RECURRING_GENERATION_ENABLED=false is the default in Compose. When explicitly enabled, the job runs once at startup and retries hourly; it considers completed America/New_York calendar days in the last 31 days (longer outages need manual review). It never creates future or current-day punches. It recalculates from current database facts, not a saved preview, and processes one employee/date transaction at a time. NOWAIT exclusive table locks and the employee row lock defer generation if competing payroll mutations are in progress. A bounded statement and lock timeout protects against prolonged waits. Plain reads remain available. Assess the cost of these broad locks and the actual application role's privileges in a disposable copy before enabling.

Existing or voided punches, pending corrections, pending leave/lunch requests and locked/signed/approved/finalized timecards are not overwritten. Fixed holidays and full-day approved leave are skipped. Partial-day leave is held for review because the current leave schema does not specify time-of-day intervals. Unknown holiday years, DST ambiguity, unsupported pay periods and rounding/forced lunch conflicts are also held. A scheduled lunch is modeled as an unpaid gap near the middle of the shift; preview runs the same rounding/lunch function used by actual timecards. The full pay-period summary runs before commit to detect missing cap history or invalid approved extra hours. Existing caps and overtime rules are not changed.

A unique employee/date generation ledger and immutable entry-ID mapping prevent repeat generation after corrections, voids or even physical deletion. Entry creation, provenance and system audit commit together; failures roll back. The ledger is independent of mutable time entries. Generated entries carry explicit notes and are labeled SYSTEM GENERATED in employee/supervisor timecards. Use existing authorized Edit Day Punches or individual punch controls for corrections; an empty day is allowed with a documented reason. Existing permission, stage, reopening and audit rules apply. Replacing a day creates manually corrected entries and retains the historical generation ledger. The scheduler never re-creates the deleted originals. A finalization check flags live generated entries sharing a date with subsequently approved leave or non-generated punches; staff must correct the entries before finalizing. No automatic deletion or changes to finalized timecards.

## Read-only preview
The Settings page can preview up to 31 days for one scoped employee. A repeatable-read read-only transaction uses the same day-planning queries as generation. Candidates are proposals only. Preview can show processed, skipped, blocked, review or candidate days.

## Rollout gates
- Verify production employee/entry ID types, timestamp semantics, roles, audit constraints, existing schema and lock permissions against a disposable restored schema before any deployment.
- Verify actual authenticated UI, normal payroll regression behavior, and every affected mutation path; fixture tests do not prove production compatibility.
- Confirm generation is disabled during initial deployment and verify a pilot employee before enabling.
- Obtain the official 2027 Edgefield County holiday schedule. The existing calendar only defines 2026; an unconfigured year is deliberately held for review.
- Explicit date suppression before generation, per-day custom hours, and optional automatic submission/approval are not implemented. They should not be assumed to work. Automatic signatures or supervisor approvals must never be fabricated; any future auto-approval design needs explicit authorized system authority and all existing approval blockers.
- Revisit the 31-day recovery bound and handling of unresolved dates before enabling. Logs record held dates; the preview exposes reasons.

## Migration (not run)
Backup and verify the database before running backend/scripts/recurring-schedules-migration.sql as the database owner. It creates schedule revisions, a generation-day ledger and entry mapping tables; the application role is granted SELECT/INSERT and required sequence access. New tables must exist before starting the changed backend, even with the job disabled, because timecard queries reference provenance. Do not use the migration against the live database until deployment approval.

Rollback: disable generation, restore the prior application commit and rebuild while retaining the tables and provenance. Do not drop schedule history or automatically reverse generated time entries. Review any generated entries using normal authorized payroll correction tools.
