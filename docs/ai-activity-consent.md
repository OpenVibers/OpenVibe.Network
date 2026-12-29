# AI activity consent check

`ai.activity@1` names a person only while the producer attests their current
`show_ai_activity` choice, and names a lender only while both that choice and
`show_me_as_lender` are on. The account switches live in
`user_preferences.site_prefs.ai_activity` (both off by default; account writes and
`GET /api/auth/me preferences.ai_activity` are owned by
`server/preferences/ai-activity.js`). Each switch carries a revision
(`preferences.ai_activity_rev`); a `PUT /api/auth/me/preferences` that names the
revision it was based on (`ai_activity_if_rev`) is stored only if no other write of
that switch was stored since, otherwise it answers `409 preferences.ai_activity_stale`
with the stored choices and changes nothing, so a save that arrives late never
undoes a newer one. A write that turns a switch on without naming that switch's
revision (a page loaded before revisions, which sends both switches as its boxes
showed) is stored only if the switch is already on or was never stored; over a
stored off it gets the same 409 and asks for a reload, so a stale tab never turns
a withdrawn consent back on. `/my` sends a refused turn-off again on the stored revision,
but never a refused turn-on: that needs a fresh click, so another tab's withdrawal
is not undone. A turn-on clicked before a refusal of that switch (queued behind the
refused save) is not sent either: only a click made after it turns the switch on. A write may name `expect_user_id`, the account the page verified;
for any other session it answers `409 preferences.account_mismatch` and stores
nothing (`/my` always names its header's account). A write that turns a switch on
without naming the account is stored only if the account already holds it on
(otherwise the same `409 preferences.ai_activity_stale` asking for a reload): a page
from before this release whose token was replaced by another person's would
otherwise turn on a switch that person never set.

Approved first-party AI-activity callers (`live`, `ai`, `blog`, `bot`, `media`)
holding the dedicated `network.ai_activity.read` grant recheck the choices for one
or more subjects through the existing `/internal/consent` mount. The legacy
content/likeness `network.consent.read` grant does not authorize this private
settings check, and the original consent purposes are unchanged:

```
POST /internal/consent/ai-activity/check
Authorization: Bearer <service token with network.ai_activity.read>
Content-Type: application/json

{ "subjects": ["usr_..."] }
```

Response, never cached (`Cache-Control: no-store`):

```json
{
  "subjects": {
    "usr_...": { "show_ai_activity": true, "show_me_as_lender": false }
  },
  "checked_at": "2026-12-20T12:34:56.000Z"
}
```

Rules:

- At most 500 subjects per call; duplicates collapse. Invalid bodies are `422`
  with `consent.invalid` (`consent.too_many_subjects` above the limit).
- Unknown, malformed, deleted, merged-away or banned subjects answer both choices
  `false` exactly like someone who never chose; the answer never says whether an
  account exists or is banned. A banned person is never named, whatever they chose.
  Their stored choices are kept, so lifting the ban answers them again on the next
  check. Malformed subject strings are never sent to the database, and every
  requested key receives a safe default (including keys such as `__proto__`).
- Only the exact boolean `true` in `site_prefs.ai_activity` turns a choice on.
  Missing rows, malformed JSON or wrong value types are off.
- A failed check is a `5xx` (`consent.error`), so the caller treats both choices
  as off and shows no name. A stored consent claim or cached answer is never
  proof for a later highlight or naming.

## Rollout

Deploy OpenVibe.Network#1538 (the account switches and preferences writer) before
enabling producers to call this check; then verify a switch on followed by a switch
off is reflected on the next fresh check.
