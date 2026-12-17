# Owner and operator migration before allowing renames

Network keeps its current integer account ID and `usr_<ULID>` subject. A handle is
a lookup or a label, not a credential. Update **all** Network issuers and consumers
before opening registration of released names. There is no new account table.

## Existing installations

1. Keep self-service renames and release of protected/legacy names disabled. Verify
   the owner's **numeric account ID** against an independent administrative record.
   Do not infer it from a current username, email, profile link or public token.
   In the authorized private admin environment, use a parameterized read:

   ```sql
   SELECT id, subject_id FROM users
    WHERE id = $1 AND role = 'admin' AND COALESCE(is_banned, 0) = 0
      AND COALESCE(is_anon, 0) = 0 AND deleted_at IS NULL AND merged_into IS NULL;
   ```

   Require one row, an existing valid user subject, and an independent cross-check.
   Stop on any mismatch, including a pending account deletion. Never auto-promote
   a name match. Repeat the ID check for any other recipient or pilot user
   (without the owner-only admin predicate when appropriate).
2. Through access-controlled deployment configuration set `OWNER_SUBJECT` to the
   exact verified subject on every replica. Migrate alert recipients from
   `OPERATOR_ALERT_USERNAMES` to `OPERATOR_ALERT_SUBJECTS`, and set
   `NETWORK_MFA_PILOT_SUBJECTS` for explicit pilot members. Both lists are comma
   separated. They do not grant ownership. `OWNER_USERNAME` is at most a name
   protection input: it never grants privileges or selects a recipient.
3. Roll out the issuer and consumers, keep old names protected during the rollout,
   and remove any old replicas before enabling rename/reassignment. Confirm there
   is no startup owner warning and the approved admin alone receives owner claims.
   Confirm owner-only pages, operator routing, and pilot access with a safe test
   event in staging. A missing or malformed pin issues no owner grants. A pin for
   an inactive or non-admin account also grants nothing. In the absence of a
   validly formed pin, admin targets are conservatively protected from deletion,
   ban and demotion. Additional recipients are never selected by name.
4. Check all consumers of signed staff capabilities. A rename does not invalidate
   an otherwise valid session. If privileges or owner assignment changed, use the
   existing targeted token revocation and credential rotation process for affected
   accounts; previously signed claims can outlive a configuration change. Verify
   revocation at downstreams before restoring sensitive access. Do not roll back to
   name-based authorizers after names have changed hands; freeze writes and roll
   forward with the verified pin.

## Bootstrap and ownership changes

Production requires explicit `ADMIN_USERNAME` + `ADMIN_PASSWORD` for boot creation
or the setup token for the initial setup API (send the token in the
`X-Setup-Token` header over TLS). Use a strong unique password. Remove bootstrap
credentials after use. The operation creates **one new admin**, not an owner. A
case-insensitive collision, held or protected handle never promotes an account or
changes an existing password. The literal initial `admin` name may bypass the
built-in name denylist, but not a configured moderation restriction, database hold
or length limit. Then verify and pin its subject as above. An invalid pin is not
repaired automatically at boot.

The owner-only `POST /api/admin/users/grant-admin` accepts exactly one identifier:
`id` or `subject_id`. Migrate old username/email selectors before cutover. The
operator CLI likewise accepts `--id <id>` or `--subject <usr_...>`. A grant changes
an active user's admin role and records the immutable target in the same database
transaction. It does not grant the owner role. For an authorized owner transfer,
verify the target independently, record the reason in the secure change ticket,
pin the new active admin on every replica, revoke the previous owner's claims
and verify the new scope before demoting the previous admin. No alias can transfer
permissions, operator routing, pilot eligibility, or account-deletion protection.

## Verification

Run `npm test -- owner-subject admin-role-events staff-claims operator-alerts profile-events`.
Repeat with `npm run test:pg` in the isolated PostgreSQL test environment before rollout.
The tests use synthetic accounts, including stale session claims, startup collisions,
parallel initial requests, failed grant audits, overlapping profile drains, outbox
failure rollback and a blocked subject followed by an eligible account.

The profile relay takes the same user lock as a writer, claims the precise queued
marker IDs using one `DELETE ... RETURNING`, and increments the profile revision
with its outbox entry. No separate process can increment for an already claimed
batch. On one local PGlite fixture with a single changed account and the SDK's
query counter, one marker took 7 statements both before and after. Batches of
100 and 500 took 106 and 506 statements at base `b8125d9`; both now take 7.
Median drain times across seven measured runs after a warm-up per case were
102.7 to 13.1 ms (100) and 392.7 to 19.6 ms (500). These are isolated measurements,
not a production latency forecast. Treat the bounded query count in the regression
test as the portable check and verify multi-connection behavior in PostgreSQL.
