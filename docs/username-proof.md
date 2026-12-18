# Username reuse release gate

Keep the rollout switches off. This gate is independent of `npm run username:preflight`:
preflight checks whether 0097 can run; this checks identity after 0096–0103.
It never enables a deployment, changes a service configuration or authorizes release.

## Legacy links and deployment order

1. Apply Network first, including [migration 0101](../migrations/0101_username_legacy_links.sql)
   and the [0103 forward lock-order fix](../migrations/0103_username_lock_order.sql).
   Leave the switches off until all Network writers are on the matched code and
   migrations. Old application code can still register with 0103, but its rename
   and maintenance paths do not coordinate the new name locks. Do not enable reuse
   on a mixed-version fleet, or roll back to an older writer after enabling it.
   Pause operator name edits and bulk imports during the writer cutover. Bulk
   SQL must take the same sorted per-name guards before touching the registry.
   The additive trigger follows the registry even for older writers. It records one
   continuity bit per canonical-name fingerprint, not a sequence of owners. Treat
   these deterministic hashes as private, not anonymous. Both sides of surviving
   history can disqualify a claim. Changing owners, unlinking or deleting a claim
   permanently disqualifies the spelling. Recovery by the same owner during a
   continuous hold does not. Neither restart nor erasing account history resets it.
2. **Keep reuse on HOLD without reconciled coverage.** Migration 0101 leaves
   `username_legacy_coverage` empty. While `NETWORK_USERNAME_ENABLED` is off,
   existing intact links still resolve to their current registry holder. A request
   to turn it on without attested coverage is logged and refused at boot. Once
   effective, those same URLs require a verified baseline as well. The per-name
   continuity guard remains mandatory in both modes: a rollback after reuse
   cannot send an old link to B. Direct subject links and fresh name searches
   are unaffected. While reuse is off, elapsed holds remain reserved: signup,
   rename and expiry cannot hand the name to somebody else. A continuous alias
   can still lead to its holder; privacy suppression and the separate recovery
   deadline still apply. A burned marker never restores a bare link. The flag
   enables expiry by an opt-in confined to the current writer transaction; old
   writers, an unset flag and new transactions default to off. Before enabling
   reuse, follow the [one-time operator
   reconciliation](username-legacy-attestation.md). Never infer coverage from
   an empty history or a successful 0097 preflight. If evidence is incomplete,
   leave the attestation absent and the switch off.
3. For old bare URLs, use the existing `identity.subject.resolve` service grant and
   `GET /internal/identity/resolve?legacy_username=<bare-name>`. Only a no-store 200
   with `{network_id, subject_id, current, renamed, legacy_link: true}` is positive.
   Revalidate the exact subject on landing. Unknown, ambiguous, expired, suppressed
   and retired names all get the same 404. An unavailable authority, older server,
   absent marker or inconsistent projection is never a reason to retry the public
   name lookup or consult a stale cache. Do not use this call to grant privileges.
4. Verify Live's subject landing and guarded historical route, then Billing's saved
   hrefs and the equivalent Tips and VIP pages. Include rollout-off and N−1 reader
   tests in consumer reviews. VIP's suite is separate, not one of the twelve probes.
   Invalidate old edge redirects and verify cache bypass before considering reuse.
   Set `LIVE_LEGACY_PROFILE_STRICT=1` and `TIPS_LEGACY_PROFILE_STRICT=1` on all
   their instances and rollback configurations before enabling reuse. Keep these
   guarded readers strict after any reuse. A local GO is not a release decision.

## 1. Disposable rehearsal

Use a clean copy of this branch and trusted, clean **release candidates** beside it,
with Node 22+ and Git. Install each lockfile separately with `npm ci --ignore-scripts`.
The command neither fetches missing repos nor chooses branches. A Network-only CI run
does **not** certify consumers. Compare every printed SHA to the release manifest.

```sh
# From OpenVibe.Network with all consumer checkouts in its parent directory:
npm run username:proof -- --local ..
```

Required siblings: `OpenVibe.Chat`, `OpenVibe.Cam`, `OpenVibe.Connect`, `OpenVibe-Git`,
`OpenVibe.Run`, `OpenVibe.Codes`, `OpenVibe.Actor`, `OpenVibe.Tips`, `OpenVibe.Billing`,
`OpenVibe.Live`, `OpenVibe.Report`. Use disposable trees without .env files. Do not run
this mode on service hosts. Use an isolated runner with outbound traffic disabled and
loopback available. The harness strips credentials and service URLs, uses temporary
homes, PGlite, loopback fixtures and Network's test egress guard. Like all unit tests,
it executes the checked-out code, not a security sandbox for untrusted revisions.

Network creates two synthetic test people through the signup trigger. It uses the
two planned issuance records, not a registry dump, to run the reconciliation on
that disposable database alone. The disabled policy must refuse a rename.
A test-only policy then renames A, verifies idempotency
and rejects B during the hold. Only the disposable reservation's expiry is advanced;
lookup must go vacant. B claims A's old name through the normal change operation.
The resulting subject/version projections drive each consumer's before/after requests.
A neutral fixture owns the chat room, DM and shares where making B an existing member
or owner would invalidate the negative control. There are only two rotating accounts.

| Check | Required observation |
| --- | --- |
| Network | An intact saved URL works while off, but not while on with no coverage. On the attested synthetic timeline verify A before and during the hold, then vacancy and denial after reuse, even on rollback. Warm and fresh subject reads remain correct. Expiry invalidates A's prior identity version. |
| Chat | Existing room and DM mentions link to A. B cannot read the DM or inherit A's timeout. A fresh mention names B. Cold directory loss creates no mention, DM or action. |
| Cam, Connect | A's viewer and named share grants still work for A only. A metadata edit and cold policy reload cannot rebind. Unverified new names grant nothing. |
| Git | Private repo URL, namespace and Git refs stay A's. B's private repo gets a separate namespace. A missing owner or offline resolver refuses creation/resolution. |
| Run, Codes, Actor | A alone retains checks administration, session access and pending decisions. Requests are refused by A, never approved or executed. No real device or secret. |
| Tips | Old pages redirect to A by subject until expiry, then refuse reuse. The direct form targets A. Stale handle checkout conflicts; retry of the same subject payment has one simulated transfer to A. Cold outage denies creator pages. |
| Billing | The ledger and refreshed movement stay with A. Wrong or missing projections give a neutral label and no link. |
| Live | A and B each retain their subject route. Stale pinned landing, missing marker, delayed projection and loss of authority fail closed. |
| Billing → Live | Replay the exact pre-rename and refreshed wallet hrefs through Live's local guard. Both must be the same `https://openvibe.live/u/<A>` and land on A. The old `/@name` URL must become a no-store 404 with no redirect. |
| Report | Published work, revenue and the durable stream link remain A's; B does not inherit the snapshot. No fallback on outage. |

A fresh lookup for a new action is expected to name B. A link previously issued for A
that now opens B is a **release blocker**, even if the original transaction is intact.
Use a stable subject or immutable profile identifier for those links; omit links if
the record has no verified binding. A saved URL containing only a handle has no
historical subject to infer. It cannot safely double as a fresh search after reuse.

Any failed assertion, missing consumer, dirty candidate, timeout, absent completion
receipt or changed link owner exits nonzero. The replays use real service code with
test peers, not deployed event transport, real payments, live machines, CDN caches,
or a coordinated multi-service transaction. Exercise those boundaries separately.
Ordinary CI runs `npm test -- username-proof` for the isolated Network transition,
verdict policy, manifest checks and read-only transaction guards.

## 2. Optional read-only evidence on an already seeded pair

Only use an authorized rehearsal pair already marked `is_test=1` on Network, with
the same resource IDs recorded **before** the rename. Never target customer records.
This mode cannot create accounts, change names, advance time, seed data, inject an outage,
start jobs or send money. If there is no authorized, completed rehearsal, keep this
gate outstanding. Do not bypass retention, flags or production safeguards to seed it.

Use an isolated operator process. Supply dedicated, least-privilege PostgreSQL read-only
connections through its secret manager, named `PROOF_<SERVICE>_DATABASE_URL`, where
SERVICE is NETWORK, LIVE, CHAT, CONNECT, CAM, GIT, RUN, CODES, ACTOR, TIPS, BILLING or
REPORT. Never put connection strings or tokens in the manifest or command line.
There is no fallback to application credentials. All checks use parameterized SELECTs
in read-only repeatable-read transactions, one service at a time. Network must verify
both test markers, the two ordered rename records, the two active registry bindings,
migration 0103, verified coverage, a continuous new name and a discontinuous reused name
before any consumer is read. Only match/hold results are printed.

Supply a private JSON object on stdin. All values are strings. Use exactly these fields:

- `a`, `b`: distinct test account subjects; `old`, `next`: A's old and new canonical names.
- `dm`, `room`: numeric DM **message** and room message IDs with a single mention of A
  by the old spelling. B must not already be a participant. `moderation`: numeric server
  timeout action ID for A. No message text is read.
- `share`: active single-recipient Connect share ID. `cameraGrant`: Cam viewer grant ID.
  `repo`: private Git repo ID in the original namespace.
- `request`: Run Companion request ID. `conductor`, `task`: Codes and Actor approval IDs.
  Expired or canceled records must still exist; these reads do not re-open them.
- `interaction`, `transaction`: a linked, settled Tips interaction and Billing transaction
  from B to A, **both marked test**. Report must have a stable snapshot with made and
  money sections published for A. Do not use real-money fixtures.

```sh
npm run username:proof -- --read-only < /private/username-proof.json
```

Missing, expired-away, ambiguous or mismatched evidence is a hold. Even a complete
match is a storage check only: it does not prove the browser, saved links, access
decisions, outage behavior, cache invalidation or transport. Keep the rehearsal
output and exact release SHAs with the private review; never commit the manifest.
