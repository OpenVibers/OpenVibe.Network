# Signing in with OpenVibe.Network

OpenVibe.Network is the one account system behind every OpenVibe site, and any app can use it. It is a standard
OAuth 2.0 / OpenID Connect provider:

| What | Where |
|---|---|
| Discovery | `https://openvibe.network/.well-known/openid-configuration` |
| Authorize | `https://openvibe.network/oauth/authorize` (code flow, PKCE S256) |
| Token | `https://openvibe.network/oauth/token` |
| User info | `https://openvibe.network/oauth/userinfo` |
| Keys | `https://openvibe.network/api/.well-known/jwks` |

A Link site gets the whole client (routes, PKCE, cookies, offline verification) from `openvibe-sdk/sso`. Third-party
apps register in the developer console ([developer-projects.md](developer-projects.md)).

## The account chooser

A browser can be signed in to several accounts at once, the way Google's sign-in works. `/oauth/authorize` sends an
interactive sign-in to the chooser (`/login`), which lists this browser's accounts, with **Use another account**,
**Create a new account** and **Forgot password**. Picking an account sends the app its code.

The chooser **does not continue by itself** on an interactive sign-in, even with one account saved. Signing out of a
site and pressing Sign in again shows the chooser. It continues without a click only:

- for the account the person chose a moment ago in the same tab (a site menu's switch or "add another account" below:
  the page remembers it for two minutes, once);
- for the account the app names with `login_hint`, when this browser has it saved.

It never continues by itself for a third-party app (the person sees its consent), when the app asks for the chooser,
or as an anonymous account.

## Parameters

| Parameter | Effect |
|---|---|
| `prompt=none` | No page: a code for the account this browser is signed in to, or `error=login_required`. Sites use it to sign people in quietly when they open a site. Refused for third-party apps (`interaction_required`). |
| `prompt=select_account` | The chooser, even when `login_hint` names a saved account. |
| `prompt=login` | The sign-in form ("use another account"). |
| `reauth=1` | A real re-authentication: the password form every time, even when this browser is already signed in, with `login_hint` prefilled and `return` as the way back. The new session's `auth_time` is now, so it satisfies the 10-minute fresh check (account deletion, the owner's AI settings, Locker reset/forget). Use this rather than `add_account=1` for those. |
| `login_hint` | The account to continue as: a username (`@` optional) or an account id. Saved in this browser: continues as it. Not saved: the sign-in form with the username filled in. |
| `nonce` | Echoed in the `id_token` (scope `openid`). |

## Asking for consent per purpose (`consent:<purpose>`)

Every AI or data use of a person is off until that person turns it on (the consent plan, L24). An app, an OpenVibe
site or a developer's app alike, asks for a purpose in the same sign-in by adding one scope per purpose beside its
own scopes, for example `scope=profile consent:ai.train consent:app.data` (Contracts 0.307.0,
`network.consent-claim@1`).

| Scope | What the screen asks |
|---|---|
| `consent:ai.train` | **Train AI on your content** (18+) |
| `consent:data.public` | **Put your content in an open dataset** (18+) |
| `consent:face.recognize` | **Recognise your face** (18+) |
| `consent:app.data` | **Use your content** |

- **Only those.** A purpose the Contracts consent family does not define (the retired `ai.looks` included) is refused:
  `/oauth/authorize` sends the app back to its `redirect_uri` with `error=invalid_scope`, and `/oauth/client-info` and
  `/oauth/confirm` answer 400 `invalid_scope`.
- **The screen.** After the person picks an account, the sign-in page lists each purpose the app asked for that the
  person has not answered yet, in plain words (`server/consent/apps.js`, wording version `2026-11-07.1`). Each one is
  its own checkbox, none ticked, and **Continue** works with none ticked. The 18+ purposes ask for "I am 18 or older"
  unless the account already confirmed it. `prompt=none` never shows the screen: it asks nothing.
- **Granted.** A ticked purpose is a `consents` row: the person, the app's client id, the purpose, when, the wording
  version and `source` `oauth`, with a `network.consent.changed` event. The person turns it off under **Apps you
  allowed** on the account page (`DELETE /api/v1/me/consent/:purpose/:client`).
- **Refused.** A purpose left unticked is kept in `consent_refusals`, and that app does not ask for it again for 30 days.
  The person can end that early with **Ask me next time** (`DELETE /api/v1/me/consent/:purpose/:client/refusal`).
- **The token.** Every token from that sign-in carries the claim `consent`: the purposes it asked for that the person
  granted to that app and that are active when the token is issued, `[]` when none. The claim is absent when no consent
  scope was asked. A refresh works it out again, so a purpose turned off is gone from the next token. The token
  response's `scope` names `consent:<purpose>` only for granted ones. An app never learns more than "not granted",
  and another app's grants never count: not on the screen, not in the claim, not in `POST /internal/consent/check`
  (which answers an app's grant only when the check names that app as `client`).

## Switching and adding accounts from a site

The shared navbar's account menu works this way on every site, whatever session the site keeps, and any site or app
can build the same links:

- **Switch:** `https://openvibe.network/login?switch_to=<account id>&login_hint=<username>&return=<the site's sign-in URL>`.
  The Network makes that account the active one (or asks for its password), then goes to `return`. The site's sign-in
  starts an ordinary authorize, and the chooser continues as the account just chosen.
- **Add another account:** `https://openvibe.network/login?add_account=1&return=<the site's sign-in URL>`: the sign-in
  form, then the same way back.

`return` must be an https origin of a first-party site (`GET /api/auth/return-origins` lists them: every domain in the
service manifests). Anything else goes to the Network's home.

## The browser extension (public client)

The OpenVibe Companion's Dock signs in as `companion`, a **public** first-party client with no secret:
authorization code + PKCE S256 only, exact redirect URIs
`https://<chrome-id>.chromiumapp.org/` and
`https://<sha1-of-addon-id>.extensions.allizom.org/`. Its access token is issued with the private
issuer `<network issuer>/dock`, the audiences `openvibe.network` and `openvibe.chat`, no `role` or
`staff_caps`, and only these scopes:

| Scope | The Dock may |
|---|---|
| `dock` | read and write the person's Dock state |
| `activity` | read the action list and notifications, mark them read, get a realtime ticket |
| `chat.read` | list and read DMs, mark a conversation read |

It may not approve an action, send a message, change the account, spend, or call another service with
that token. The refresh token lives 30 days, rotates on every use and is revoked by the extension's
Sign out, by the account page's **Signed-in apps** section (`/my`), or by signing out everywhere.

## Signing in with other apps (the first wave)

People can sign in to OpenVibe with an account they already have. The first wave is Google, Discord, Twitch, GitHub,
Microsoft, Apple, Kick, X, Roblox, Facebook and Steam; the owner sets each one up under **Sign-in apps** in the admin
Setup tab, and only a switched-on provider with its keys set is drawn on `/login`.

- **Protocols.** OIDC providers (Google, Discord, Twitch, Microsoft, Apple, Roblox, Facebook) use discovery, `state`,
  PKCE S256 and a `nonce`; the `id_token` is checked for signature, `iss` (Microsoft's `{tenantid}` is resolved from the
  token's own `tid`, never compared to `common`), `aud`, `exp`/`iat` and the nonce, and `alg: none`/`HS*` is refused.
  OAuth 2.0 providers (GitHub, Kick, X) use PKCE and a profile endpoint; GitHub's address is taken from
  `/user/emails` (primary and verified), while Kick and X addresses are never proof. Steam uses OpenID 2.0, and its
  assertion is verified server-side with `check_authentication` against the pinned endpoint.
- **State lives in the database** (`signin_states`, migration 0083): the SHA-256 of the cookie's value, one row per
  started flow, ten minutes, deleted as it is read (a replay finds nothing). The PKCE verifier and the nonce are sealed
  in that row, and the browser carries the state in the host-only `__Host-ov_signin` cookie. No process-local map.
- **Accounts, safe by default.** A linked identity signs its person in. A new identity makes a **new account** (username
  from the provider's name, made unique; `password_hash = '!provider'`, the sentinel for "no password"; the provider's
  picture; the address only when the provider verified it). A name in another script is read into Latin letters
  (Cyrillic, Greek, Japanese kana, Hangul, Arabic, Hebrew, Thai, Devanagari; `server/identity/transliterate.js`, no
  network); a name with no reading, an email address sent as the
  name, a provider's placeholder or a refused name gives a neutral `vibe_` and four
  letters or digits, never the provider's. Such a made-up name has a `username_made_up` row (migration 0195): it
  may be changed once within 30 days. `/my` shows it as one line, "Your name here is vibe_k3x9. Change it?", with the
  field in it, until the name is changed or the line pressed away (`answered_at`, migration 0196); the change is the
  ordinary rename (`usernames.change`: the old name stays reserved and keeps leading to its person), allowed for that
  account while renames stay off for everybody else, and a second change is refused. An account still named after its
  provider (`!provider` and a refused provider or company name) gets the same row at its next visit (`/api/auth/me` or
  a provider sign-in) and one notice in the bell; nobody is renamed without them (`server/identity/made-up.js`). Provider, company and site names with any number behind them (`google`,
  `google7`, `steam_2`, every provider id, `openvibe…`) are refused for every new name; accounts that have one keep it
  and may still undo a rename away from it.
- **Names that are dealt** (`names_dealt` in the admin settings: `off` by default and exactly the above, `staff`, `on`;
  `server/identity/name-deal.js`, migration 0197). When on, a first provider sign-in is named with the first of three
  names of two words (openvibe-shared/names: one from the site in the sign-in's return address, one from the moment,
  one from anywhere), never the provider's: not the username, not the display name, not the link's handle, not the
  audit line. The other two stay held for the visit; the name has the made-up offer, so closing keeps it and the one
  change stays open. `POST /api/auth/names/deal` deals three for a visit (cookie `ov_names`, kept as a hash); they are
  held ten minutes and refused to every other visit in sign-up, in a rename and in the next deal. 12 deals a visit,
  30 names held from one address. Sites about private things (sign-in, mail, money) bring no words of their own.
  Before going on, the new account sees its three names as cards on `/login?names=first` (`public/js/names-first.js`,
  openvibe-shared name-cards.js; `GET /api/auth/names/first`): tapping one renames it through the ordinary rename,
  closing keeps the first, then on to exactly the address a sign-in went to before (an app's sign-in: its confirm on
  the same page, so a popup keeps its opener). The provider's name is offered in one quiet line ("only you see this"):
  it is kept in the process's memory for that visit and that account only, ten minutes at most, never in a row, an
  event, a log line or another answer. With `staff`, `/admin/names-preview` shows staff the same screen with real
  names held for nobody (`GET /api/auth/names/preview`).
  Sign-up by e-mail shows the same cards above the form (`signupNames`; `GET /api/auth/username/policy` says
  `names_dealt: true` only when on): the three are dealt and held for the visit, the name field takes the front card's
  name until the person types in it, and its small picture draws whatever it holds; the form itself is unchanged. A
  dealt name kept at sign-up is made up, so it gets the one change; a typed one does not. `names-first.js` is loaded
  only by a page that shows cards: off, the sign-in page loads nothing of them.
  A signed-in person's names are held for the account, not for the cookie: a deal asked with the Bearer token
  (`/my` on openvibe.my, which never sends Network's cookie, and Deal again after a first sign-in) is held under a
  keyed hash of the account id, and a first sign-in's three move to the account once it exists. Availability and the
  rename take them with the token alone. Only an account whose one change is open is dealt (staff too, to try it);
  `GET /api/auth/username` then says `names_dealt: true`, and the made-up line on `/my` (and its bell notice,
  `/my#made-up`) opens the same cards: a tap is the one change, "Keep it" is still one press, the old name keeps
  leading to the person. When no names can be dealt, the line is the field as before.
  The cards fit where they are shown (`login.css`, `my.css`, until openvibe-shared's name-cards.css has it): while
  they are up, the mark and "One account. All of OpenVibe." are one small line, so the 420 x 640 sign-in popup shows
  the cards and all their buttons without scrolling; "I'm …" is one line even for a 16-letter name, and where the cards
  are narrow "Say it" is the speaker sign alone. At sign-up the rule for letters is said only once somebody types a
  name of their own.
  A **verified email that matches an existing account never
  links or merges**: the person is sent back to `/login` with "This email has an OpenVibe account: sign in to it, then
  link <provider>" (ADR-029).
- **Linking** from the account page (`/my`, **Ways to sign in**) uses `GET /api/auth/connect/<id>?mode=link`, and
  `DELETE /api/auth/connect/<id>/link` removes one — unless no other way in that works today would stay (no password,
  no passkey, no second linked app that is usable now), which answers `409 last_way_in`. A linked app that is switched
  off (by the owner or at the provider) is not a way back, and neither is one whose state cannot be read right now: when
  only such an app would stay, the removal answers `503 ways_in_unknown` and nothing is removed. `GET
  /api/auth/connect/apps/status` lists each app's link state for the page, with `usable` (`true`, `false`, or `null`
  when it cannot be told), read once for the whole answer so `usable` and `can_unlink` agree with the removal itself;
  an app the person has linked stays on that list while it is not offered, shown as not working right now. When the
  list cannot be read, `/my` says so and never shows an app as "not linked".
- Every start, sign-in, link, unlink and refusal is an audit row (`signin_*`), with no token, code or secret in it.
- **A switched-off app is unavailable.** When the owner's Setup **Test** finds that the provider itself turned the
  OpenVibe app off or deleted it (Google's `disabled_client` / `deleted_client`), it says so in plain words and records it
  in `signin_provider_health` (migration 0149) with a one-way digest of the provider's settings it read. Until a later
  Test passes, or the owner saves other settings for that provider (the answer is then about keys no longer in use),
  `/login` and `GET /api/auth/connect` leave that provider out, a start from an old button comes back to
  `/login?error=provider_unavailable` (an app's sign-in keeps its query), and a link start answers `503
  provider_unavailable`. Wrong keys are not this: they keep the button, and the owner's own switches and keys are never
  changed. Each Test has a place in line, when it started (never two the same): its answer is recorded only when the
  provider's settings did not change while it ran and no Test that started later is recorded; otherwise, or when the
  record cannot be saved, the Test answers "Unknown: …" (`unknown: true`), never a pass and never a failure. Setup's row
  keeps the answer of the Test that started last and was confirmed; an unknown answer does not change it. A recorded
  place more than five minutes past the clock (written while the clock ran ahead) orders nothing, for the page and for
  Setup's row, so a passing Test after the clock is set right still brings the provider back. A `/login`
  drawn with no provider keeps an empty, hidden place for them, so a cached copy shows a provider that is back, and a
  page restored by Back or Forward (the back-forward cache) reads the providers again.

The old Discord link-only flow keeps its paths: `/api/auth/discord/link` and `/api/auth/discord/callback` are an alias
of the same flow, so an existing Discord app registration keeps working.

Owner rows live in the `network.signin` namespace, one `<provider>.<field>` per input (the client id, the secret, and
Apple's Services ID/Team ID/Key ID/private key), a `<provider>.enabled` switch, and `signin_switch` for all of them at
once. Each row's description carries the exact redirect URI to copy into that provider's app
(`https://openvibe.network/api/auth/connect/<provider>/callback`), and the secret rows are sealed by the config vault.

`test/signin-providers.test.js` covers it with recorded provider answers (no network).

**The key watch** (`server/auth/providers/watch.js`, off by default) runs Setup's Test on a schedule, so a provider that
switched OpenVibe's app off (Google's `disabled_client`), deleted it or stopped taking its keys is caught without
anyone pressing Test. Set `NETWORK_SIGNIN_WATCH_MINUTES` (at least 15, at most a day) to turn it on. Each run tests every
switched-on provider with the same check as Test (nothing is granted). A provider that fails two runs in a row opens
one operator alert for the owner (source `signin-watch`, pushed). The next pass (or one of Check all now, below), or
switching the provider off, closes it. An unknown answer (see above) is neither: no strike, and an open alert stays open
as it is. The watch never changes a switch or a key; its Test is recorded like Setup's, so a confirmed "off" hides the
button and a pass brings it back. `test/signin-key-watch.test.js` covers it.

**Check all now** (Setup, under Sign-in apps, owner only) runs the watch's check right away, even with the watch off
(`POST /api/admin/setup/sign-in-check`), and shows each switched-on provider's answer: **Works**, **Not working**, or
**Not known** for an unknown answer (see above), which is neither and closes nothing. Each answer is also kept as that
provider's last test (an `ai_config_test` row per set, testable key, in Test's shape: tied to the value it tried, with
Test's outcome rule, `passed`, `failed` or `unverified`, and `started_at` when that app's check began), so its rows go
from Not tested to Connected or Not working after the press. A provider's check tries its client id and secret together,
so each row's digest covers every field of that provider, as Test's does (`testedDigest`): saving a new secret makes the
old answer stale on the client id row too. An unknown answer is kept as Test keeps it, `unverified` with `unknown: true`,
so it neither fails nor passes the rows. It is kept once per check, and not at all when the sign-in settings changed
while it checked, the stored keys could not be read or a row could not be saved (an app's rows are saved in one
transaction, all or none), nor for an app whose row got a Test begun after that app's check began (the Test's answer is
newer and stays; the page says so). A Test begun before the check that only finishes while it runs is the older answer
and does not stop it. Each Test is recorded like Setup's, so a confirmed "off" hides that provider's button and a pass
brings it back; no switch or key changes. The press is audited as `setup_signin_check`, with the failing, the unknown
and the closed apps apart. A provider that works has its open watch alert closed at once (its line says "Its alert is
closed."; the notification turns to Resolved), unless a key was saved or an app switched since the check began, or a
watch run reported it failing after that. The close and its notification's Resolved are one transaction: if either
fails, neither is written, the answer says the alert could not be closed, the audit names no close, and the next press
(or the watch's next pass) closes both. A failing provider never opens an alert here, and after such a close the watch
again needs two failed runs to open one. A second press while a check runs shares its answer only while the sign-in
settings are unchanged: after a key is saved or an app switched, it checks again. A discovery document with no https
token endpoint counts as not working (the keys could not be checked). `test/setup-signin-check.test.js`,
`test/setup-signin-check-records.test.js`, `test/setup-signin-check-late.test.js` and
`test/setup-signin-check-closes-alert.test.js` cover it.

## Signing out

A site's **Sign out** ends that site's session and keeps the browser from signing back in quietly (`ov_sso_hint=guest`).
The next Sign in shows the chooser. Signing out of OpenVibe.Network itself (openvibe.network/my) removes the account
from this browser.
