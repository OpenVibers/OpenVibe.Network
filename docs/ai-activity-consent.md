# AI activity consent check

`ai.activity@1` names a person only while the producer attests their current
`show_ai_activity` choice, and names a lender only while both that choice and
`show_me_as_lender` are on. The account switches live in
`user_preferences.site_prefs.ai_activity` (both off by default; account writes and
`GET /api/auth/me preferences.ai_activity` are owned by
`server/preferences/ai-activity.js`).

First-party services holding `network.consent.read` recheck the choices for one or
more subjects through the existing `/internal/consent` mount:

```
POST /internal/consent/ai-activity/check
Authorization: Bearer <service token with network.consent.read>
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
- Unknown, malformed, deleted or merged-away subjects answer both choices `false`
  exactly like someone who never chose; the answer never says whether an account
  exists.
- Only the exact boolean `true` in `site_prefs.ai_activity` turns a choice on.
  Missing rows, malformed JSON or wrong value types are off.
- A failed check is a `5xx` (`consent.error`), so the caller treats both choices
  as off and shows no name. A stored consent claim or cached answer is never
  proof for a later highlight or naming.
