# Username registry readiness

Use a restored, isolated copy first. Do not send mail or events from it, and restrict
access to the preflight results and legacy labels. Back up the database and test
restoration. The regression fixture uses only synthetic accounts:
`npm test -- username-backfill`, then `npm run test:pg -- username-backfill` with
the disposable PostgreSQL test harness.

Check the migration ledger on each existing database:

```sql
SELECT id, name, phase FROM ov_migrations
WHERE id IN ('0095','0096','0097','0098','0099','0100','0101','0103') ORDER BY id;
```

1. Finish the preceding release through 0095 first. The SDK may hold 0092 for
   the seven-day N-1 contract window and return without applying later files.
   Respect the window; do not forge ledger entries or change the clock. Boot now
   requires `0097 / username_backfill` on both PostgreSQL and PGlite.
2. On the candidate release, run `npm run username:preflight` with the
   migration database's `DATABASE_DIRECT_URL`. It checks the same SQL used by
   0097 in a read-only, repeatable-read transaction, prints no account names,
   and works before 0096 or after a partial attempt. Once 0097 is applied, it
   reports that and exits successfully. Do not treat a passing read as permission
   to skip the migration's in-transaction checks. OpenVibe.Host's Network
   preflight gate runs the candidate command before restarting the current
   service; install that Host change before rollout. The Network unit also
   runs it before boot as a fallback, but a systemd pre-start check happens
   after the old service is stopped and is not the pre-restart release gate.
3. Reconcile invalid registered handles, case-fold collisions, undated history,
   and conflicting unexpired holds privately. Never pick a winner by row order,
   infer ownership from text, silently merge accounts or grant new privileges.
   Configure [owner and staff subjects](owner-subject.md) first. Drain old
   username, profile, registration and admin writers; keep renames disabled.
4. Apply in sequence using the migration role. 0096 and 0097 commit separately.
   A failed 0097 leaves the 0096 guard and valid concurrent inserts intact;
   keep writes paused, investigate, correct only reviewed records with an
   authorized audit trail and rerun the same migration. Do not drop the
   registry or roll back to writers that rely on handles for authorization.
5. Confirm 0097, reconcile active claims against live account IDs, and verify
   the queue drains before enabling changes. Case-only history creates no
   alias. Earlier live promises retain only the remainder of 180 days from
   their original timestamp; new standard reservations default to 90 days.
   0098 adds history ordering and 0099 adds the public-profile sitemap index.
   0100 lets affected account holders dismiss their private notice across devices.
   Legacy display text stays out of public lookups, tokens and events. It remains
   readable by the affected person in their account data download, even after
   dismissal, but cannot be restored as a separate display name. Include it
   in retention and erasure procedures.
6. 0101 adds the private continuity guard for saved recipient links. The migration
   does **not** certify historical coverage. Keep reuse on hold and follow the
   [reconciliation and release gate](../username-proof.md) before rollout.
7. 0103 is the forward fix for the signup/rename lock inversion. Leave 0101
   applied. Schedule a quiet writer cutover and drain old rename, staff and
   maintenance transactions before applying 0103 and starting the new app.
   The new binary requires 0103 on boot; the old binary can still register
   against 0103 for never-issued names but cannot opt into reuse, and does not
   take the new name locks in every writer. With reuse off, already elapsed
   holds stay reserved even for old signup and maintenance calls. Keep reuse
   off until all writers are updated. Do not roll back below this pair after
   reuse begins. Do not disable the registry triggers for imports or maintenance.

If a later rollout is stopped, disable mutations, retain the guarded schema
and use compatible readers. A point-in-time restore needs explicit approval
and reconciliation of intervening writes and already delivered events.
