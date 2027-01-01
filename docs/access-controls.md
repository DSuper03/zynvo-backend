# Worker access controls

## Rollout

1. Apply the additive `20270101000000_session_version` migration before
   deploying the Worker. Wait for the database migration workflow to finish.
   The application needs the new column for both login and authenticated reads.
2. Check the staging Clerk secret, database binding and rate limit bindings.
   The web and mobile Clerk clients must send a session token with the
   same verified email and user ID. Older clients that omit the token must
   update. Password sign-in remains available to verified password accounts.
3. Deploy the Worker, then the web app. The web app requires a 204 response
   from `POST /api/v1/user/upload-access` before contacting ImageKit.
   Confirm one small image upload, one organizer roster read and one
   admission with staging accounts. Test camera and offline sync separately.
4. Monitor request status counts, database query counts and latency during
   rollout. The Worker checks account state for authenticated requests.
   Check that the production database connection does not cache session
   lookups across writes. Use a runtime database role separate from the
   migration role and review its grants with the database owner.

## Session behavior

Existing expiring backend tokens belong to version zero. A password change,
successful reset or authenticated `POST /api/v1/user/logout-all` increments
the account version. Previous backend tokens then stop working. This action
does not end independent Clerk sessions. Existing single-device sign-out
behavior is unchanged. If rolling back, keep the column and the version
check in place to preserve revocations.

## Operational checks

- Verify the configured one-minute limits in staging. Login aliases share
  30 requests per client IP. Each account gets 20 upload authorizations,
  100 live scans, 10 roster reads and 10 offline batches per minute.
  Offline batches contain at most 500 entries. The local fallback counts
  requests in one isolate only.
- Review increases in 401, 403, 429 and 5xx responses by route. Keep raw
  tokens, URLs and uploaded data out of incident reports.
- Verify the storage provider's access and retention settings separately.
  The Worker authorizes upload requests. The web handler inspects image
  headers and sizes. Direct uploads rely on the provider's file policies.
- Run `npm run type-check:worker` and
  `npx vitest run test/worker/access-controls.test.ts` after regenerating
  Prisma Client. The migration test uses an in-memory PostgreSQL engine.
  The concurrent admission test uses the test database double. Confirm
  behavior with two scanners against staging before enabling it at an event.
