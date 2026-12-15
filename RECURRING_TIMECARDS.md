# Recurring timecards — draft, phase 1

This branch implements **schedule management and read-only generation preview**. It intentionally does not generate punches, modify leave, submit or approve timecards, or change payroll. Do not merge/deploy until reviewed and integration tested.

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
After approval, backup and verify the database; run backend/scripts/recurring-schedules-migration.sql as the database owner in the target database before enabling the UI. It adds schedule revisions, a durable generation-day ledger, and entry-ID mapping tables with application role SELECT/INSERT and sequence permissions. Verify the actual employee ID type, role, audit schema, and constraints against a disposable copy first. Test as timeclock_app; the application role should not have UPDATE or DELETE on revisions. Verify both global and department-scoped admins, unrelated users, concurrent revision conflicts, and audit rollback.

Rollback application code to the prior deployed commit and rebuild; leave the table and its history intact. Do not drop production schedule history as part of rollback. No production deployment or migration was performed for this draft.

## Read-only generation preview

The Settings page can preview up to 31 days for one scoped employee. The API uses a read-only repeatable-read PostgreSQL transaction. It selects the effective revision per date, inspects existing/voided punches, signed/approved/finalized cards, pending corrections, pending lunch requests, approved/pending leave, effective forced-lunch settings and lunch waivers. It runs proposed intervals through the existing timecard summary function to detect rounding/lunch mismatches. A candidate is not an approved or persisted time entry.

The current county holiday calendar only defines 2026. Preview deliberately stops with a review flag for any unconfigured calendar year; obtain the official 2027 county holiday schedule before enabling 2027 generation. Full-day approved leave and fixed holidays are skipped. Partial-day approved leave is flagged for manual review because existing leave records do not contain time-of-day intervals. Ambiguous/nonexistent daylight-saving times and shifts crossing an offset change are held for review. Current dates are skipped until the local day has ended.

The draft now has a persistence helper and a durable generation ledger; no route or scheduler invokes the helper. Automatic job orchestration, explicit date suppression, current-period correction workflow, provenance display throughout timecards, and automatic approvals remain incomplete. A disposable PostgreSQL workflow exercises schema, scope, audit rollback, preview, concurrent duplicate prevention, and deletion-resistant provenance; it does not establish compatibility with the full production schema. Existing punch/leave writers do not all use a common employee lock; the generation writer must address concurrency and subsequent leave changes before being activated. No production database or time records were changed.
