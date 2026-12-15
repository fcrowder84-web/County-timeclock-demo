# Google Play reviewer access

The existing mobile application redeems the same six-digit code and stores the same trusted-device credential. No Android or iOS build is required. Reviewer access is disabled by default. There is no database migration.

## Prepare

1. In the employee database, designate a dedicated, active **local** test account. It must have `role='employee'`, no Portal user ID, and no active department-head assignment. Never use a real employee or a privileged account. The reviewer session receives only `access` and `view_own_time` regardless of the account's other saved permissions.
2. Generate a random six-digit code and store its SHA-256 digest only in the production `.env`. Six digits have limited entropy; distribute the code privately and rotate it after review.
3. Generate a random 32-byte URL-safe `GOOGLE_REVIEW_REVOCATION_ID`. This identifies the current reviewer credential generation; changing it invalidates all previously issued reviewer sessions and device credentials.
4. Inspect existing trusted-device credentials issued to the designated employee. Existing version-1 credentials have no reviewer marker. This release rejects them while `GOOGLE_REVIEW_EMPLOYEE_ID` remains set. Keep that variable set even after disabling reviewer access. If the test account is changed, deactivate the old account before changing the ID, or rotate `TIMECLOCK_DEVICE_SECRET` (or the SSO secret used as its fallback) to revoke all trusted devices.

## Deploy on CT205

1. On CT205, preserve the production-only changes and any untracked backup before updating the checkout. Run the following from a root shell. The archive is outside the repository and mode `0700`; keep it in protected storage.

   ```sh
   cd /opt/county-timeclock
   backup_dir="$(mktemp -d /root/county-timeclock-premerge.XXXXXXXX)"
   chmod 0700 "$backup_dir"
   git rev-parse HEAD > "$backup_dir/commit"
   git diff -- backend/routes/auth.js docker-compose.yml > "$backup_dir/production.patch"
   cp -p -- backend/routes/auth.js docker-compose.yml .env "$backup_dir/"
   git ls-files --others --exclude-standard -z | while IFS= read -r -d '' path; do
     mkdir -p -- "$backup_dir/untracked/$(dirname -- "$path")"
     cp -p -- "$path" "$backup_dir/untracked/$path"
   done
   printf 'Preserved production files in %s\n' "$backup_dir"
   ```

   The `read -d` loop requires Bash; run the block with `bash` on CT205. Verify the saved files before updating the checkout. Do not copy the backup directory into Git.
2. Review and merge the PR through the normal process. Then update `/opt/county-timeclock` to the approved main commit. Do not overwrite the production `.env`.
3. In `.env`, set `GOOGLE_REVIEW_ENABLED=true`, `GOOGLE_REVIEW_EXPIRES_AT` to a future UTC ISO-8601 timestamp, `GOOGLE_REVIEW_EMPLOYEE_ID` to the dedicated account, `GOOGLE_REVIEW_PIN_HASH` to the lowercase SHA-256 hex digest, and `GOOGLE_REVIEW_REVOCATION_ID` to the random value. The old PIN hash and employee ID can be retained, but the enable, expiration and revocation variables are new and required.
4. Configure the trusted proxy chain described below. Set `TIMECLOCK_PROXY_SECRET` in `.env` to a new random secret of at least 32 characters, shared only between the frontend and backend containers. Populate `config/trusted-reverse-proxies.conf` with `set_real_ip_from` for the **immediate reverse proxy's source IP or CIDR as seen by the frontend container**. Never trust `0.0.0.0/0`, all Docker networks, or Cloudflare ranges unless Cloudflare directly connects to this container. The file is deliberately empty by default.
5. Run `bash scripts/check-google-review-account.sh` for a read-only eligibility check. It reports only `ELIGIBLE` or `NOT ELIGIBLE` and requires access to `.env` and the database. Run `docker compose config --quiet` to verify interpolation without printing secrets, then `docker compose up -d --build backend frontend`. Confirm normal pairing from two distinct client addresses and reviewer redemption, and check `timeclock_audit_log` for `google_review_login_success` and `google_review_login_failed`. Failed entries record an address and reason only.

### Cloudflare and reverse proxy chain

The intended chain is Cloudflare → external reverse proxy → frontend Nginx → backend. The external reverse proxy must accept Cloudflare's client-address header only from verified Cloudflare source ranges, discard incoming `X-Real-IP` and `X-Forwarded-For` values from arbitrary clients, and **replace** `X-Real-IP` with the verified client address. Configure its firewall so clients cannot bypass that proxy. The frontend Nginx trusts only the immediate proxy CIDR in `config/trusted-reverse-proxies.conf`; its real-IP module then rewrites `$remote_addr` and exposes the original proxy peer in `$realip_remote_addr`. It overwrites all client address headers sent to the backend and adds a shared secret header. The backend requires the secret, a valid client IP, and proof that Nginx performed a trusted proxy rewrite. Missing or malformed proxy configuration returns HTTP 503 for mobile code redemption. Normal pairing and reviewer sign-in stay unavailable until this chain is configured. The backend's loopback port does not permit header spoofing without the shared secret.

Before enabling, verify the actual immediate proxy address and its Cloudflare validation configuration on production. The repository cannot prove the external proxy's live configuration. Keep `GOOGLE_REVIEW_ENABLED=false` until the proxy chain and two-client pairing check pass.

Disable access by setting `GOOGLE_REVIEW_ENABLED=false` and recreating the backend. Keep `GOOGLE_REVIEW_EMPLOYEE_ID` set to block old unmarked device credentials. Rotate `GOOGLE_REVIEW_REVOCATION_ID` when restarting a review period. Deactivate the account to revoke all of its access.

## Rollback

Restore the recorded production commit and Compose file, keep reviewer access disabled, and rebuild the backend. The previous production-only reviewer code is not a safe rollback target. Deactivate the dedicated account or rotate the trusted-device signing secret if rolling back to a version that accepts old reviewer-issued device credentials. No database rollback is required.

## Limits

The existing pairing rate limiter is process-local and keyed by the verified client address from trusted frontend Nginx. A reviewer-specific aggregate limit of 20 failed guesses per 10 minutes limits distributed guessing on a single backend instance; normal valid one-time pairing codes bypass that aggregate limit. A restart resets both in-memory limits. Audit writes use the existing best-effort audit helper. Server restarts revoke in-memory sessions, while signed reviewer device credentials remain valid until expiration, disablement, account deactivation, or revocation ID rotation.

The mobile Quick Punch page needs `clock_in_out` for `/quick-status`; a reviewer with only `access` and `view_own_time` cannot use its punch screen. The account can review read-only timecard views without modifying real payroll records. If Google Play requires the punch screen to work, a separate sandbox environment or a dedicated test-data isolation design is required before enabling that capability.
