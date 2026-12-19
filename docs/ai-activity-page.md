# AI at work: the public page and what remains

`/ai` is an independent read-only consumer of the merged
[`network.ai-activity-summary@1`](https://github.com/OpenVibers/OpenVibe.Contracts/blob/29021d30665c62e3ce7f1db8ccf3e03480b99b4b/contracts/network/ai-activity-summary.v1.json).
It shows only published counts per site, action kind and completed UTC hour. No totals over suppressed
rows, profiles, rankings, raw events, or client tracking are added. Requests omit credentials. A valid
empty response is not an outage or a zero. A missing or invalid JSON response displays an unavailable
state and does not retain previously displayed rows. While SSE is unavailable, a valid GET can be
refreshed with bounded polling; the page suspends requests when hidden or left. This page is not
indexed before there is a verified data source. It does not change `/api/v1/ai/activity` or install one.

## Separate rollup and consent work (not implemented here)

1. Keep ingestion off until supported first-party producers can prove both **the source** of a bucket
   contribution and that it is publicly visible. The v1 public-only event's `actor` is optional naming
   consent, not a visibility proof or a way to count distinct people. It also has no source handle
   for later visibility changes. Do not derive proof from past activity, trust caller-provided booleans,
   or count private channels/posts, DMs, unlisted media, or unverified sources. Before making anything
   public, choose a producer-owned verification and invalidation contract that works after restarts.
2. The smallest safe rollup foundation is an inert writer/reader with no mount or subscription: exact
   dedupe for authenticated, positively verified contributions, a unique site/kind/UTC-hour publication
   row, one atomic finalization per closed hour, and an irreversible whole-bucket withdrawal marker.
   Reject late events from modifying any finalized count. Unknown current eligibility or missing
   provenance fails closed; never publish a new number for a previously published bucket. Keep the public
   projection to the read boundary's 24-hour closed window. Document and test expiry of private
   dedupe/provenance records only after the replay and withdrawal windows are bounded; never keep raw
   event content. The plan caps future public cards at 200; this page does not store cards.
3. Network's existing self-service consent registry needs two new account-only purposes, off by
   default, with Contracts validators, database constraints and withdrawal support. No app permission,
   lending enablement, or general data sharing substitutes for either switch. Before any name is
   shown, reread active consent; lenders need both switches. Do not attach names to aggregate rows.
   The named highlight feed and private weekly view are separate work.
4. Keep the v1 rule: fewer than three in a site/kind/hour displays “a few”; publish no unmasked
   sub-hour counts or totals. If the floor must also count distinct people rather than activity
   counts, the upstream source must verify a safe distinct-contributor threshold without exposing
   identifiers. A v1 anonymous event with `actions: 3` does not establish three contributors.
