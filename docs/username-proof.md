# Username reuse release gate

Keep the rollout switches off. This gate is independent of `npm run username:preflight`:
preflight checks whether 0097 can run; this checks identity after 0096–0099.
It never enables a deployment, changes a service configuration or authorizes release.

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

Network creates two synthetic test people through the signup trigger. The disabled
policy must refuse a rename. A test-only policy then renames A, verifies idempotency
and rejects B during the hold. Only the disposable reservation's expiry is advanced;
lookup must go vacant. B claims A's old name through the normal change operation.
The resulting subject/version projections drive each consumer's before/after requests.
A neutral fixture owns the chat room, DM and shares where making B an existing member
or owner would invalidate the negative control. There are only two rotating accounts.

| Check | Required observation |
| --- | --- |
| Network | Warm and fresh profile handlers resolve each subject to its own profile. Expiry invalidates A's prior identity version. |
| Chat | Existing room and DM mentions link to A. B cannot read the DM or inherit A's timeout. A fresh mention names B. Cold directory loss creates no mention, DM or action. |
| Cam, Connect | A's viewer and named share grants still work for A only. A metadata edit and cold policy reload cannot rebind. Unverified new names grant nothing. |
| Git | Private repo URL, namespace and Git refs stay A's. B's private repo gets a separate namespace. A missing owner or offline resolver refuses creation/resolution. |
| Run, Codes, Actor | A alone retains checks administration, session access and pending decisions. Requests are refused by A, never approved or executed. No real device or secret. |
| Tips | The pre-rename form conflicts; retry of an existing subject checkout has one simulated transfer to A. A cold app with unavailable Network cannot resolve a creator. |
| Billing | The ledger and refreshed movement stay with A. Wrong or missing projections give a neutral label and no link. |
| Live | A's linked channel and pinned action survive reuse; a delayed projection and directory loss fail closed. |
| Billing → Live | Recheck the **captured pre-rename wallet href**, not just the refreshed href. Replay only the path through Live's local channel guard. Both must still identify A. |
| Report | Published work, revenue and the durable stream link remain A's; B does not inherit the snapshot. No fallback on outage. |

A newly typed bare handle is expected to name B. A link previously issued for A
that now opens B is a **release blocker**, even if the original transaction is intact.
Use a stable subject or immutable profile identifier for those links; omit links if
the record has no verified binding. A saved URL containing only a handle has no
historical subject to infer. Review legacy links separately before enabling reuse.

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
both test markers, the two ordered rename records and the two active registry bindings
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
