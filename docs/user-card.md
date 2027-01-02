# Shared user card read

`GET /api/v1/people/:username/card` is a public, credential-free CORS read. The owner enables it with the existing owner-only `PUT /api/admin/settings`: `{"key":"user_card_enabled","value":"true","type":"boolean"}`. It defaults off and returns HTTP 503 `{"error":"user_card.disabled"}` until enabled. No production setting is changed by this migration.

Example (optional fields are omitted when hidden or unavailable):

```json
{"username":"Example","display_name":"Example","avatar_url":"https://openvibe.network/avatar/Example?s=160","profile_url":"https://openvibe.network/@Example","level":4,"streak":3,"badges_count":2,"followers":10,"live":{"now":true,"site":"live","url":"https://openvibe.live/@Example"},"channel_url":"https://openvibe.live/@Example","active_sites":[{"id":"live","name":"Live","url":"https://openvibe.live"}]}
```

Network owns global levels (ask 241), followers, identity and history. Quest supplies the daily completion streak in the person's chosen time zone, with yesterday's streak retained until today's end, and the badge count. Live supplies current channel state; a missing channel or failed source is absent, never an invented offline state. No presence/last-seen timestamps, page titles, visited URLs or shared relationships leave the public read. The only viewer-dependent data is `actions`, and only when the viewer sends their token (see Actions).

The aggregate has a process-local 30-second cache capped at 2,000 entries; concurrent misses share one promise. All card enrichments share this aggregate cache. Quest/Live card reads time out after two seconds, refuse redirects, and use only operator-configured service origins. Account eligibility and visibility are reread before cache use. HTTP responses use `Cache-Control: no-store` so browsers/CDNs cannot keep a hidden field alive. Unknown, banned, deleted, merged and anonymous accounts return 404; old handles temporarily redirect to the canonical read.

`GET/PUT /api/v1/me/card-visibility` reads/patches booleans for `display_name`, `avatar_url`, `live`, `level`, `streak`, `badges_count`, `followers`, `active_sites`, `channel_url`. Fields default on except `active_sites`, which requires explicit opt-in to share site names from the last seven days of history. A private profile suppresses every enrichment; hidden Live places suppress live/channel links, hidden presence suppresses live state, and leaderboard opt-out suppresses level. Paused history or retaining private/mature history suppresses weekly sites. Public-place exclusions also filter sites. These stronger choices override card preferences. Preferences are included in account export and cleared on deletion.

`code_links` is always present: the profiles elsewhere the person proved with a one-time code, exactly as `server/identity/code-links.js` `shown()` gives them to `/@name` (`[{ place, label, handle, url, mark, proof: "code" }]`, lapsed ones left out, an account merged into this one counted as the person's). A private profile's card has `[]`, and so does a card whose links cannot be read. `GET /api/users/:id/card` likewise leaves every `proof: "code"` entry out of `linked_services` on a private profile.

## Actions (ask 287)

The read gains `actions: [{ id, label, href|method, state }]`, computed per request with the
viewer's token and never cached. Send the Network session as `Authorization: Bearer …` (or the
session cookie); a missing, expired or revoked token reads as anonymous, never a 401. Without
a viewer — or on the viewer's own card — the card keeps only Profile/Channel. A viewer who
blocked the person sees Unblock + Report; a viewer the person blocked sees Block + Report.

For a signed-in viewer and another person, neither blocking the other:

```json
{"actions": [
  {"id": "message", "label": "Message", "href": "https://openvibe.chat/messages"},
  {"id": "follow", "label": "Follow", "method": "PUT", "path": "/api/v1/me/follows/channel/Example", "state": {"following": false}},
  {"id": "add-friend", "label": "Add friend", "method": "PUT", "path": "/api/v1/me/friends/Example", "state": {"friendship": "none"}},
  {"id": "tip", "label": "Tip", "href": "https://openvibe.tips/Example"},
  {"id": "watch", "label": "Watch together", "href": "https://openvibe.live/@Example"},
  {"id": "mute", "label": "Mute", "method": "PUT", "path": "/api/v1/me/mutes/Example", "state": {"muted": false}},
  {"id": "block", "label": "Block", "method": "PUT", "path": "/api/v1/me/blocks/Example", "state": {"blocked": false}},
  {"id": "report", "label": "Report", "method": "POST", "path": "/api/v1/me/reports", "body": {"target": "Example", "reason": "other", "detail": ""}, "state": {"reported": false}}
]}
```

`{ id, label, href }` opens somewhere: Message starts in the chat inbox, Tip opens the
person's tip page on OpenVibe.Tips, and `watch` opens their channel and appears only while they
are live. `{ id, label, method, path, state }` calls the Network route with the viewer's token
(a `report` also carries `body`). `state.friendship` is one of `none`, `pending` (I added them
— the action reads Cancel request), `requested` (they added me — the action reads Accept),
`friends`. Mute/Unmute and Block/Unblock carry their state the same way. The client must send
the viewer's Network token with the read for these to appear; the bare public read (a site
fetching with no token) keeps Profile/Channel only.

Staff tools follow Contracts' staff-role map, not a second role list here: a viewer holding
`staff.moderation.logs` also gets the Review queue and the User-reports queue filtered to the
person. Follow/Unfollow reuse `PUT/DELETE /api/v1/me/follows/channel/:target`; Block/Unblock
reuse `PUT/DELETE /api/v1/me/blocks/:target`. New beside them:

- `GET /api/v1/me/mutes`, `PUT/DELETE /api/v1/me/mutes/:subjectOrUsername` — hush one person's
  non-staff notices (server/identity/mutes.js). Nobody mutes themselves; guests neither mute
  nor are muted.
- `GET /api/v1/me/friends`, `PUT/DELETE /api/v1/me/friends/:subjectOrUsername` — add one
  direction at a time; friends when both are active (server/identity/friends.js).
- `POST /api/v1/me/reports { target, reason, detail }` — file about another person (reasons:
  `spam`, `harassment`, `impersonation`, `explicit`, `scam`, `other`; 201 new, 200 while one is
  still open). Staff holding `staff.moderation.logs` read `GET /api/v1/staff/user-reports`
  (`?status=open&target=usr_…&kind=person|site&limit=`), and `GET /api/v1/staff/user-reports/names?subjects=`
  gives the usernames of people who are in reports (no one else, at most 200). The admin
  panel's **User reports** tab (`/admin#user-reports[?target=usr_…]`, where the card's staff
  link goes) shows that queue as cards: who (or which site), why, the words, who reported and when.
- `POST /api/v1/me/reports { site, reason, detail, page_url, help_ticket }` — a safety report
  about an OpenVibe site instead of a person (plan 110): OpenVibe.Help sends the footer's
  "Report a problem" on with the person's own token. `site` is exactly an OpenVibe host
  (`openvibe.live`, or a host a service manifest lists; a made-up subdomain is refused), `page_url` an http(s) address kept as text and never fetched,
  `help_ticket` the `tkt_…` conversation staff answer in. Same reasons, the same queue (each
  entry has `kind`: `person` or `site`) and the same public counts; one open report per person
  and site. Off unless `NETWORK_SITE_SAFETY_REPORTS` is on.
- `GET /api/v1/transparency/reports` — public counts only (plan 110): for each of the last 12
  finished UTC months (each shown from a day after it ends), how many reports came in, by
  reason. A count from 1 to 4 is `null`; when a reason is hidden, the smallest shown ones are
  hidden too until two or more are and they add up to 5 or more, and the zeros beside them are
  `null` as well, so subtraction gives nothing away (the test checks every month of up to 14
  reports against the rule). The counts come from `user_report_intake`, an anonymous count per
  month and reason that filing adds to and erasure leaves alone, so a finished month never
  changes between reads; status is not published, as it changes after the month ends. No id,
  person, text or day is published. Off unless `NETWORK_REPORT_TRANSPARENCY` is on
  (server/identity/report-transparency.js).

Mute, friend and report changes carry no relayed event yet: nothing consumes them, so the
revision only orders the card's state. A service that should honour a mute reads the same
subject pairs the way it reads blocks; that internal read (with its own Contracts capability)
is a follow-up.

## Next for the design (For Fable)

Build the common card appearance and the account controls for field visibility (including explicit weekly-site sharing), using this read and the Shared hook. No new page styling ships here. Render the `actions` array (kit buttons: `ovk-btn ovk-btn--primary|quiet`); a `method` action calls its Network route with the viewer's token. Site-specific rows (Live: mod actions; Quest: rank) remain follow-up work outside this read.
