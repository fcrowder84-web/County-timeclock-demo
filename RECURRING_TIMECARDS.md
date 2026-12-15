# Recurring timecards — draft, phase 1

This branch implements **schedule management only**. It intentionally does not generate punches, modify leave, submit or approve timecards, or change payroll. Do not merge/deploy until reviewed and integration tested.

## Management
App Admin permission plus existing employee scope is required. The Settings page links to Recurring Timecards. Each change creates an immutable dated revision with employee, actor, workdays (Monday=1 through Sunday=7), start/end time, unpaid lunch, effective date, optional end date, and state. Save/activate, suspend, resume and remove are supported. Removed schedules remain available in history. An optimistic revision check and employee row lock prevent lost concurrent edits. The revision and audit entry are inserted in one transaction. No schedules are assigned automatically.

The initial phase accepts future county-local dates and same-day shifts only. Preview shows nominal scheduled hours, not calculated payroll hours. Automatic approvals and retrospective corrections are not implemented.

## Future generation contract
For a work date, select the highest revision ID with effective_date <= work date. If that revision is suspended/removed or past its end_date, generate nothing; never fall back to an older active revision. A newer revision can replace a previously saved future change. Check employee activity at generation time. Do not infer actual hours worked from the schedule; generated entries must be explicitly labeled as scheduled.

Before adding a scheduler:
- inspect actual schema, existing per-employee/period locks, payroll calculations and approval paths;
- design an idempotent per-employee/work-date ledger with provenance and suppression on manual correction/deletion;
- enforce payroll finalization locks and skip existing manual/actual punches;
- avoid double counting holiday/approved leave or forced lunch; handle partial-day leave and rounding explicitly;
- recover missed eligible days after restarts with bounded batches; use America/New_York dates and explicit DST behavior;
- implement preview and explicitly confirmed current-period corrections with no finalized record modifications;
- keep automatic submission/approval off by default; use audited system authority and preserve all approval blockers;
- validate with PostgreSQL integration tests and full existing regression suite, including concurrent generation and correction tests.

## Phase 1 migration (not run)
After approval, backup and verify the database; run backend/scripts/recurring-schedules-migration.sql as the database owner in the target database before enabling the UI. It adds only the schedule revision table/index and application role SELECT/INSERT and sequence permissions. Verify the actual employee ID type, role, audit schema, and constraints against a disposable copy first. Test as timeclock_app; the application role should not have UPDATE or DELETE on revisions. Verify both global and department-scoped admins, unrelated users, concurrent revision conflicts, and audit rollback.

Rollback application code to the prior deployed commit and rebuild; leave the table and its history intact. Do not drop production schedule history as part of rollback. No production deployment or migration was performed for this draft.
