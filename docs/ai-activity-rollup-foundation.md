# AI activity: closed-hour reference policy (not deployed)

`server/ai-activity-policy/closed-hour.js` is a disconnected, in-memory reference
policy. Nothing imports it at startup. It creates no database table, API route,
event subscription, timer, production reader, or data transfer. It is not
authoritative on its own and is not safe to mount or use as a replacement for
durable publication state. It neither depends on Network #1513 nor on the public
`/ai` page.

The reference accepts an ID from the
[normal event envelope](https://github.com/OpenVibers/OpenVibe.Contracts/blob/29021d30665c62e3ce7f1db8ccf3e03480b99b4b/contracts/events/event-envelope.v1.json#L7-L24),
not the envelope itself. An explicit, trusted and current source view has to
resolve it to an allowlisted site and kind, UTC minute, and positive safe action
count. Stored receipts contain only the opaque event ID, closed/open hour
coordinates and action count. A private, unlisted, unknown, or stale lookup
never enters memory. Neither a claimed source, generic “public” flag, nor
`actor: null` is proof of public eligibility.

- A stable receipt is counted once. It cannot be repurposed for another bucket.
  Only the current UTC hour accepts contributions. Once the hour closes, its
  count does not change. Late receipts never revise a published snapshot.
- Every read requires fresh proof of complete window coverage, then proof of
  current public eligibility on the **whole** bucket. An authoritative
  withdrawal irreversibly omits the full bucket, never a new total with some
  receipts subtracted. An uncertain or incomplete view returns a distinct
  **unavailable** result with no rows, not an available empty snapshot.
  Previously published buckets with unverifiable eligibility cannot revive.
- A nonzero count of 1 or 2 is “a few.” For a numeric count the reference
  additionally requires authority to confirm the minimum cohort of three
  without returning identities. Three actions alone cannot prove three
  contributors. A bucket without that proof is not relabeled “a few.”
  No subtotals, raw receipts, names, or person dimensions are returned.
- The reference keeps only the current and latest 24 closed UTC hours,
  including uncertainty/withdrawal markers and dedupe receipts. Activity
  prunes expired state; there is no deployment retention job. There is a
  hard ceiling of 4,096 accepted IDs per hour. Overflow makes the relevant
  window unavailable rather than publishing a truncated count. The cap and
  no-late policy are conservative reference limits, not production sizing.
  Clock rollback does not reopen an hour or restore retired data.

## What must exist before enabling any reader

The merged [v1 payload](https://github.com/OpenVibers/OpenVibe.Contracts/blob/29021d30665c62e3ce7f1db8ccf3e03480b99b4b/contracts/events/payloads/ai.activity.v1.json#L1-L14)
intentionally withholds private and identifying details. It does not establish
the durable association from a receipt to the underlying producer-controlled
object and its access decisions. The generic envelope is not a substitute.
A real Network consumer needs a first-party authority allowlist and a
versioned, current proof of source coverage, visibility and withdrawal. The
source must be able to recheck **all** contributions, with no person details
delivered to this public projection; if it cannot, leave the public reader off.
A count cannot be promoted into distinct people based on v1 data.

A later database adapter must make receipt dedupe, UTC-hour finalization,
immutable published values, and terminal withdrawal atomic across processes
and restarts. Keep receipts/proofs only as long as the replay, public window,
and withdrawal rules actually require, and use an explicit expiry job in
production. Decide how bounded delayed producer delivery is accounted for
before finalization. An unavailable authority must be represented separately
from an available empty window all the way to clients, including on SSE; do
not silently convert this reference result to the existing read boundary's
empty array fallback. Never expose the reference authority callbacks as an
API, accept per-event free text, or enable historical event backfill.

Naming consent is separate from this anonymous rollup. Before naming anyone
there must be a current, self-only, default-off “Show my AI activity” choice;
lenders need that and the separate “Show me as a lender” choice. This policy
does not store or read either preference.

Run the disconnected assertions with `node --test test/ai-activity-closed-hour.test.js`.
