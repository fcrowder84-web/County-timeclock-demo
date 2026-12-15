#!/bin/sh
set -eu
cd /opt/county-timeclock
# Read-only check. Report status only; never print the employee ID or row.
set -a
. ./.env
set +a
case "${GOOGLE_REVIEW_EMPLOYEE_ID:-}" in ''|*[!0-9]*) echo 'Reviewer account: NOT ELIGIBLE'; exit 1;; esac
result=$(docker compose exec -T postgres psql -X -qAt -U timeclock_user -d county_timeclock \
  -v reviewer_id="$GOOGLE_REVIEW_EMPLOYEE_ID" <<'SQL'
SELECT CASE WHEN EXISTS (SELECT 1 FROM employees e WHERE e.id=:'reviewer_id'::int AND e.active IS TRUE AND e.is_active IS NOT FALSE AND e.role='employee' AND e.auth_source IS DISTINCT FROM 'portal' AND e.portal_user_id IS NULL AND NOT EXISTS (SELECT 1 FROM department_heads dh WHERE dh.employee_id=e.id AND dh.active IS TRUE)) THEN 'ELIGIBLE' ELSE 'NOT ELIGIBLE' END;
SQL
)
case "$result" in ELIGIBLE) echo 'Reviewer account: ELIGIBLE';; *) echo 'Reviewer account: NOT ELIGIBLE'; exit 1;; esac
