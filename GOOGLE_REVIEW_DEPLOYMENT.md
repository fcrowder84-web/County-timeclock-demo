# Google Play reviewer access

The existing mobile application redeems the same six-digit code and stores the same trusted-device credential. No Android or iOS build is required. Reviewer access is disabled by default. There is no database migration.

## Prepare

1. In the employee database, designate a dedicated, active **local** test account. It must have `role='employee'`, no Portal user ID, and no active department-head assignment. Never use a real employee or a privileged account. The reviewer session receives only `access` and `view_own_time` regardless of the account's other saved permissions.
2. Generate a random six-digit code and store its SHA-256 digest only in the production `.env`. Six digits have limited entropy; distribute the code privately and rotate it after review.
3. Generate a random 32-byte URL-safe `GOOGLE_REVIEW_REVOCATION_ID`. This identifies the current reviewer credential generation; changing it invalidates all previously issued reviewer sessions and device credentials.
4. Inspect existing trusted-device credentials issued to the designated employee. Existing version-1 credentials have no reviewer marker. This release rejects them while `GOOGLE_REVIEW_EMPLOYEE_ID` remains set. Keep that variable set even after disabling reviewer access. If the test account is changed, deactivate the old account before changing the ID, or rotate `TIMECLOCK_DEVICE_SECRET` (or the SSO secret used as its fallback) to revoke all trusted devices.

## Deploy on CT205

1. Back up `/opt/county-timeclock/.env` and record the current commit and Compose file. Preserve the production changes to `backend/routes/auth.js` and `docker-compose.yml` separately before updating the checkout; the GitHub branch replaces their reviewer logic.
2. Review and merge the PR through the normal process. Then update `/opt/county-timeclock` to the approved main commit. Do not overwrite the production `.env`.
3. In `.env`, set `GOOGLE_REVIEW_ENABLED=true`, `GOOGLE_REVIEW_EXPIRES_AT` to a future UTC ISO-8601 timestamp, `GOOGLE_REVIEW_EMPLOYEE_ID` to the dedicated account, `GOOGLE_REVIEW_PIN_HASH` to the lowercase SHA-256 hex digest, and `GOOGLE_REVIEW_REVOCATION_ID` to the random value. The old PIN hash and employee ID can be retained, but the enable, expiration and revocation variables are new and required.
4. Run `docker compose config` to verify interpolation, then `docker compose up -d --build backend`. Confirm normal pairing and reviewer redemption, and check `timeclock_audit_log` for `google_review_login_success` and `google_review_login_failed`. Failed entries record an IP and reason only.

Disable access by setting `GOOGLE_REVIEW_ENABLED=false` and recreating the backend. Keep `GOOGLE_REVIEW_EMPLOYEE_ID` set to block old unmarked device credentials. Rotate `GOOGLE_REVIEW_REVOCATION_ID` when restarting a review period. Deactivate the account to revoke all of its access.

## Rollback

Restore the recorded production commit and Compose file, keep reviewer access disabled, and rebuild the backend. The previous production-only reviewer code is not a safe rollback target. Deactivate the dedicated account or rotate the trusted-device signing secret if rolling back to a version that accepts old reviewer-issued device credentials. No database rollback is required.

## Limits

The existing pairing rate limiter is process-local and keyed by request address. Deploy behind a trusted reverse proxy with accurate client IP handling and one backend instance. A distributed attacker can spread guesses across addresses; a six-digit reusable code should be short-lived. Audit writes use the existing best-effort audit helper. Server restarts revoke in-memory sessions, while signed reviewer device credentials remain valid until expiration, disablement, account deactivation, or revocation ID rotation.
