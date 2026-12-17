# Username registry readiness

Use a restored, isolated copy first. Do not send mail or events from it, and restrict
access to the preflight results and legacy labels. Back up the database and test
restoration. The regression fixture uses only synthetic accounts:
`npm test -- username-backfill`, then `npm run test:pg -- username-backfill` with
the disposable PostgreSQL test harness.

Check the migration ledger on each existing database:

```sql
SELECT id, name, phase FROM ov_migrations
WHERE id IN ('0091','0092','0095','0096','0097') ORDER BY id;
```

1. Finish the preceding release through 0095 first. The SDK may hold 0092 for
   the seven-day N-1 contract window and return without applying later files.
   Respect the window; do not forge ledger entries or change the clock. Boot now
   requires `0097 / username_backfill` on both PostgreSQL and PGlite.
2. Reconcile invalid registered handles, case-fold collisions, undated history,
   and conflicting unexpired holds privately. Never pick a winner by row order,
   infer ownership from text, silently merge accounts or grant new privileges.
   Configure [owner and staff subjects](owner-subject.md) first. Drain old
   username, profile, registration and admin writers; keep renames disabled.
3. Apply in sequence using the migration role. 0096 and 0097 commit separately.
   A failed 0097 leaves the 0096 guard and valid concurrent inserts intact;
   keep writes paused, investigate, correct only reviewed records with an
   authorized audit trail and rerun the same migration. Do not drop the
   registry or roll back to writers that rely on handles for authorization.
4. Confirm 0097, reconcile active claims against live account IDs, and verify
   the queue drains before enabling changes. Case-only history creates no
   alias. Earlier live promises retain only the remainder of 180 days from
   their original timestamp; new standard reservations default to 90 days.
   Legacy unrelated display values are private migration records, never
   event fields. Include them in retention and erasure procedures.

If a later rollout is stopped, disable mutations, retain the guarded schema
and use compatible readers. A point-in-time restore needs explicit approval
and reconciliation of intervening writes and already delivered events.
