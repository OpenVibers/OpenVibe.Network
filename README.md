![OpenVibe.Network](https://openvibe.network/shared/social/network.jpg)

# OpenVibe.Network

**One account for every OpenVibe site** — [openvibe.network](https://openvibe.network). Sign-in, profiles, follows, OpenCoins and your machines.

**Live site:** https://openvibe.network · **API docs:** https://openvibe.services · **For AI:** https://openvibe.network/llms.txt
**Run it:** `npm ci && npm run dev` · **Tests:** `npm test`

Part of the [OpenVibe network](https://openvibe.network); [help](https://openvibe.help), the [SDK](https://github.com/OpenVibers/OpenVibe.SDK) and the [developer API](https://openvibe.services).

## Purpose

Identity and account service for the OpenVibe network. Manages user accounts, OAuth2 authorization, theme preferences, notifications, email alerts, anonymous identities, the network-wide OpenCoins wallet, and internal APIs that connect all OpenVibe services together.

**Part of the [OpenVibe network](https://openvibe.network)** — `https://openvibe.network`

---

## What it does

- **SSO Identity Provider** — "One Account. All of OpenVibe." Central registration and login, OAuth2 Authorization Code flow for OpenVibe.Live, OpenVibe.Tools, OpenVibe.Games, and OpenVibe.Media.
- **Refresh tokens** — stored only as a SHA-256, rotated on every use as the next `generation` of the sign-in's `family_id`; presenting an already rotated token again (after a 10-second grace for two tabs refreshing at once) revokes the whole family and is audited (`oauth_refresh_reuse`). Rows from before this change still work: a raw row is hashed the first time it is presented. `server/auth/refresh-tokens.js`.
- **OpenID Connect** — discovery at the issuer's root, `/.well-known/openid-configuration` (also RFC 8414's `/.well-known/oauth-authorization-server`; the older `/oauth/...` alias was retired in plan T2). With scope `openid` the code grant adds an RS256 `id_token` (aud = client, the authorize `nonce` echoed, `sub` = the Network id as a string, `subject_id` = the canonical usr_ id); `/oauth/userinfo` returns the same claims for an access token (`server/auth/oidc.js`).
- **Unified Notification System** — Cross-service notifications with priority levels, category filtering, toast popups, bell badge, sounds, and rich content (buttons, inputs, media). All services push notifications to the central API; clients poll every 15 seconds.
- **Email Alerts** — Critical notifications (moderation actions, system alerts) can be delivered by the built-in email service. Configuration is managed through the admin panel.
- **Anonymous Users** — Browse and interact without an account. Anon users receive a unique number, can accumulate stats, and optionally link to a registered account later.
- **Multi-Account Switching** — Google-style account management. Users can add multiple accounts and switch instantly, including an anonymous mode.
- **Theme Catalog** — Shared theme system with ~30 built-in themes and community submissions. Theme preferences sync across all services.
- **Per-site theme overrides** — one theme follows a person to every site, and an override is their exception for one service ("Games in Neon Tokyo", "Live in Daylight"). `GET /api/themes/me/active?service=<id>` answers that service's theme (`override: true`, with the `service` named) or the person's global theme (`override: false`); a missing or unknown service answers exactly as before. The person owns their own list at `GET /api/themes/me/overrides`, `PUT /api/themes/me/overrides/:service` and `DELETE /api/themes/me/overrides/:service` (the theme and the custom colours are validated as `PUT /api/themes/me` does), at most 50 per person, and every change is kept in the theme history with the service recorded.
- **Admin Panel** — email configuration, user management (role changes, bans), broadcast notifications, system health dashboard, and audit log.
- **Setup** (`/admin#setup`, owner only) — one checklist of everything only the owner can give the network: keys, accounts, caps and a few registrations. It lists every field a service's config namespace marks `x-owner-input` (openvibe-shared 4.125.0), reached through the owner settings proxy (`server/admin/ai-config-proxy.js`, seventeen services), Needed first, then Provider problem, Not working, Not tested (saved, but no test of that value has passed yet), Connected and Optional, with a counted summary. A key is written once through the proxy (fresh sign-in, the service's vault, audit, alert) and never shown again; **Test** asks the service to try it and keeps the one-line answer, which counts only for the value it ran against (a key replaced during the test gets no result), by when the test began (a slow older test never replaces a newer one), and only when the provider said yes or no (a test that ran out of time leaves the key Not tested); an agent's save shows as saved only on its grant's receipt; Network's own to-dos (legal registrations, DNSSEC at the registrar, a top-up) are its `network.setup` namespace with **Mark done** (`server/admin/setup.js`). A Needed or Not working row (not a legal to-do marked done that still needs its proof) can carry the owner's dated **provider problem** note (a broken CAPTCHA, keys no longer issued, an IAM, billing or identity approval the provider has not made): the row turns **Provider problem**, says since when, and stops counting as a thing that needs the owner until the note is 30 days old, when it asks the owner to look again (`POST /api/admin/setup/problems`, kept as a `setup_problem` audit row, no email addresses or account numbers). The AI tab and every admin page explain their words; `/admin#glossary` lists them.
- **Reviewer queue** (`/admin/review`) — one staff-only page for every Wiki page, Blog draft, AI brief and Trade company page waiting for a person, grouped by site with the publishing gate's noindex reason in words. Approve (indexable) or keep hidden calls the owning service's own review route and writes its own review log. Community themes are a section of it for admins only (the role `/api/admin/themes` asks), decided by the theme source's own review (a reason with words in it to reject, `reviewed_by` kept; the first decision stands, so a stale form or a retry on a decided theme changes nothing); pending themes are paged 200 at a time with the true total and a link to the next page; App access requests (a developer app's capability waiting in `dev_grants`) are a section for the owner or admin of the app's project, the role that approves them today, and are decided by the developer store's own `decideGrant` (its allowance rule and `dev_audit` row; staff as such see none, and a settled request stays settled; `/admin/review/count?only=grants` gives such an owner or admin only that number, shown with a link to the section on the account page's Approvals, only for the account its header shows, and named apart in the admin panel's Review queue tab; that link names the account, and the queue shows nothing to another account signed in on Network, and sends a signed-out visit to sign-in and back). Each person sees and decides only the sections their own role opens, and the queue sends no alerts. With `NETWORK_REVIEW_MEDIA=1` (off by default), staff holding `staff.content.moderate` also see OpenVibe.Media's images held by the image check, read-only: each links to OpenVibe.Vision's operator review, where the decision is made, and only editorial staff can decide a publication.
- **Internal API** — Server-to-server endpoints for token verification, user lookup, notification push, account linking, and audit logging. Every route takes a capability-scoped service token; the deployment-wide key they used to accept was retired on 2026-09-29 (plan T2, [docs/retirement.md](docs/retirement.md)) and opens nothing.
- **Developer projects (foundation)** — projects, members, apps (OAuth clients with `app_` subjects), hashed client secrets with rotation and revocation, capability grants within a staff-set allowance (sandbox apps also get a default sandbox allowance of public Media, Events-app and Tools-job capabilities, so a new project works without staff), recorded quotas, per-project usage from the services' hourly rollups (`GET /api/v1/projects/:project/usage`) and an append-only audit at `/api/v1/projects`. Its events can be relayed to OpenVibe.Events through an outbox when `OV_EVENTS_INTERNAL_URL` is set. Bearer user tokens only; the console over this API is OpenVibe.Services at openvibe.services (it moved there from OpenVibe.Codes on 2026-10-08). See [docs/developer-projects.md](docs/developer-projects.md).
- **Public discovery** — `/.well-known/openvibe`, `/api/v1/registry/*` and `/contracts/*.json` (services, capabilities, contract schemas) answer any origin with `Access-Control-Allow-Origin: *`, preflight included, so a browser app can discover the platform directly. Every other route keeps the first-party CORS allow-list (`server/public-cors.js`).
- **Public profiles** — `/@<username>`: one page per person with their picture, bio, when they joined, what they wear and the items they own in [OpenVibe.Inventory](https://inventory.openvibe.network) (plan T21). The same data is at `GET /api/v1/profiles/:username`, open to every origin. An old username answers 301 to the current one. A person can hide their profile from Edit Profile (`users.profile_public`); a hidden one shows only the name and picture and is not indexed. Items are read with the Network's own service token and kept 60 s per person (`server/profile/public.js`).
- **OpenCoins Wallet** — Network-wide currency. User balance/history at `/api/coins/*`; atomic credit/debit/transfer for services at `/internal/coins/*` with idempotency-key dedupe.
- **User modules** — versioned per-person preferences and summaries in namespaces owned by services (openvibe-contracts `manifests/namespaces`); see [User modules](#user-modules).
- **Online status** — each person has a presence of online, away, do not disturb or invisible, with an optional status line and one emoji, carried across every site. `POST /api/v1/me/presence/heartbeat` keeps it fresh (the shared navbar sends it every 60 s while the page is visible), `PUT /api/v1/me/presence` sets the chosen state, and `GET /api/v1/presence?subjects=…` answers only for people who follow the caller or are their mutual friends (and themselves), never for someone the caller only follows or only shares a DM conversation with (anyone can open one with anyone), never for a stranger, never for someone who blocked the caller or whom the caller blocked, and never for an invisible person; last seen is never returned. `network.presence@1` and `network.presence.changed@1`, contracts 0.318.0, `server/presence/`. Chat reads it through `GET /internal/presence` (`network.presence.read`); there a person's own entry is what everyone sees plus their chosen do not disturb, never Invisible or a hidden status line. Live streaming makes `live: true` (Live's list is cached 30 s, also after Live fails to answer, and callers at the same moment share one read). Every row is in the person's export and erased with the account (ADR-033).
- **Who's online (the footer)** — `GET /api/frame/online` (also `/api/chrome/online`) is public: it counts the signed-in people seen in the last thirty minutes and names only those who turned on "Show me in Who's online" in Edit Profile (`users.online_listed`, off by default, `PUT /api/auth/profile { online_listed }`), with their status shown and not Invisible. The server holds the list 30 s, but never answers from a list read before a change to any of those choices (`server/frame/service.js`, `server/frame/seen.js`); a browser or the edge may still show an older answer until its own cache runs out (`max-age=30, stale-while-revalidate=120`).
- **The Dock's state** — the little floating surface every OpenVibe site draws (your agent, your chats, your activity) follows the person across every domain, because `localStorage` is per site and the state lives here instead. `GET /api/v1/me/dock` and `PUT /api/v1/me/dock` (`network.dock-state@1`, `network.dock-result@1`, contracts 0.251.0; `server/dock/`). See [docs/dock.md](docs/dock.md).

## Your account ID

Every person on OpenVibe has one canonical id, `usr_…`: the **account ID**. It is what apps,
robots and services ask for when they ask for "your OpenVibe account ID", and it is the id every
OpenVibe service keys a person's data by.

A person sees their own on their account page (`https://openvibe.network/my`, Profile → Account
ID): the id in a chip with a Copy button. It is nobody else's — the API answers it for the
signed-in person only.

### API

- `GET /api/auth/me` — the signed-in person's own account. `user.subject_id` is the account ID
  (`usr_…`); an account that has none gets one minted on its first call.
- `GET /api/v1/viewer` — who is looking, for apps and mods: `{ viewer: { signedIn, rank, staff, owner, id, username } }`,
  rank being guest, member, streamer, mod or admin. No token is a guest (200); a bad token is a 401. It is the model
  the shared navbar gives a page as `OV.viewer()` (which adds the visit and the device).

```bash
curl -s https://openvibe.network/api/auth/me \
  -H "Authorization: Bearer $OV_TOKEN" | jq -r '.user.subject_id'
```

`OV_TOKEN` is that person's own access token (the `ov_token` cookie, an OAuth access token, or an
`Authorization: Bearer` header). The answer carries the caller's own id and nobody else's.

### With openvibe-sdk

The SDK has no client for `GET /api/auth/me`, so a service that already holds the person's token
reads the id from the token's claims:

```js
const { verifyUserToken } = require('openvibe-sdk/auth');
const claims = await verifyUserToken(token, { jwks: 'https://openvibe.network/api/.well-known/jwks' });
claims.subject_id;   // 'usr_…' — the account ID
```

`openvibe-sdk/identity` goes the other way: `resolve({ subjectId })` turns an account ID into the
person's username and picture (a service token, `identity.subject.resolve`).

---

## Owns

- accounts, sessions, anonymous identities, canonical subjects (`usr_…`, `gst_…`)
- OAuth2/OIDC (the network's token issuer and its signing key), service principals and their grants,
  developer projects, apps, credentials, grants and quotas (ADR-014), mod principals
- notifications and email, themes and theme preferences, user modules, platform blocks, the follow
  graph (ADR-030), creator analytics (ADR-021), the OpenCoins wallet
- node principals: a person's paired machine (`lnk_…`) with a one-time pairing code, a scoped credential and a
  token; a revoke — by the pairing service, its owner, or an account deletion — stops the machine and is announced
  as `network.link.revoked@1`
- the machines hub (`/api/v1/machines`, plan L34): a person's machines, their roles and what they do right now.
  Bot stays the registry underneath — Network calls it as the person, so Bot checks the machine is that person's
  own — and Network publishes what changes (`network.machine.online`, `.offline`, `.paired`, `.roles_changed`,
  `.revoked`). A token that acts for the person (an app's, or a run's) may read the machines, rename one and
  revoke one; pairing a machine and choosing its roles come from the person's own session only, because a
  machine paired that way would carry the person's jobs and their desks.
- the service registry (`/api/v1/registry/*`, `/.well-known/openvibe`), the status page, the network
  changelog proxy, and the files at `/shared/*` (the pinned openvibe-shared release)

## Does not own

- money (OpenVibe.Billing), channel points and streams (OpenVibe.Live), each service's data (a user
  module's namespace belongs to the service that owns it)
- the contracts it serves (OpenVibe.Contracts) and the Frame's code (OpenVibe.Shared)

## Depends on

- `openvibe-contracts` v0.317.0 (registry manifests, capability checks), `openvibe-sdk` v0.158.0 (PostgreSQL
  and Valkey adapters, events, per-actor limits, universal telemetry), `openvibe-shared` v4.223.1, pinned by release tarball
- OpenVibe.Events (Network's outbox relay; the events it consumes), OpenVibe.AI (the `network.site_copy`
  workflow), OpenVibe.Blog (the changelog feed it proxies)
- email (Resend), Discord and GitHub when their secrets are set ([Provider secrets](#provider-secrets))

## Capabilities

Implemented here (the service manifest's `capabilities`, audience `openvibe.network`):
`identity.subject.resolve`, `mods.grant.manage`, `network.account.deletion.confirm`,
`network.account.export.contribute`, `network.ai_training.read`, `network.analytics.creator.read`, `network.blocks.read`,
`network.coins.credit|debit|transfer`, `network.follows.read|write`, `network.presence.read`, `network.integration.github.read`,
`network.modules.read|write`, `network.notifications.push`, `network.operator.alert`,
`network.project.manage|read`, `network.secret.use`, `network.staff.read` and `network.status.incident`. The grants other
services hold are seeded in [server/identity/principals.js](server/identity/principals.js).

The hub's own two, `network.machines.read` and `network.machines.manage` (Contracts 0.261.0), are checked by name
here, next to the token and the consent: the check is the same one the contracts' own guard makes, and this one also
holds the app's consent and the person's own session (see [server/registry/machines.js](server/registry/machines.js)).

Called elsewhere: Network is the issuer, so it signs its own `svc:network` tokens: `events.event.publish`
(and `events.delivery.admin` for the admin Events views) at OpenVibe.Events, `ai.run.create` /
`ai.run.read` at OpenVibe.AI for the footer's site copy, and `bot.machine.manage` at OpenVibe.Bot for the
machines hub.

## Architecture

```
openvibe.network (port 4000)
├── server/
│   ├── index.js              # Express app, CORS, service init, periodic tasks
│   ├── config.js             # Port, JWT, DB, OAuth, connected services
│   ├── auth/
│   │   ├── routes.js         # Register, login, profile, anon sessions, multi-account, follows
│   │   └── oauth-routes.js   # OAuth2 authorize, token, OIDC discovery
│   ├── notifications/
│   │   ├── notification-service.js  # CRUD, preferences, email queue, cleanup
│   │   ├── routes.js                # REST API for notification UI
│   │   ├── email-service.js         # Resend email service (sends, logs, queue)
│   │   └── mail-frame.js            # notification/digest mail in Shared's frame, in the person's theme
│   ├── admin/
│   │   └── routes.js         # Admin panel API (email settings, users, broadcast, health)
│   ├── themes/
│   │   └── routes.js         # Theme CRUD, user preferences
│   ├── internal/
│   │   └── routes.js         # Server-to-server API (verify-token, user sync, notif push)
│   └── db/
│       └── database.js       # PostgreSQL handle (openvibe-sdk/db), migrations/, boot seeding
├── public/
│   ├── index.html            # Landing page (hero + service cards)
│   ├── login.html            # Animated login/register page
│   └── my.html               # Account management (profile, sessions, notifications)
├── deploy/
│   ├── nginx/                # openvibe.network.conf; network-subdomains.conf (status/themes/admin/auth/api. redirects); parked-domains.conf
│   ├── scripts/              # deploy.sh (runs `ovhost deploy network`)
│   └── systemd/              # openvibe-network.service (EnvironmentFile=/etc/openvibe/network.env), .socket + socket.conf drop-in
└── .env.example
```

---

## Setup

```bash
# 1. Install dependencies
cd OpenVibe.Network && npm install

# 2. Generate RSA keys for JWT signing
mkdir -p data/keys
openssl genrsa -out data/keys/private.pem 2048
openssl rsa -in data/keys/private.pem -pubout -out data/keys/public.pem

# 3. Configure environment
cp .env.example .env
# Edit .env — set ADMIN_USERNAME, ADMIN_PASSWORD, and optionally SETUP_TOKEN and BOOTSTRAP_PROFILE.
# In production also set DATABASE_URL (the runtime role through PgBouncer), DATABASE_DIRECT_URL (the owner
# role on a direct connection, for migrations) and VALKEY_URL (shared limit counters). Without
# DATABASE_URL, development uses an embedded PGlite database in data/pglite; production refuses to boot.

# 4. Run
npm start

```

Production bootstrap creates the first admin only when explicitly configured. It never promotes or resets an existing account. Pin the verified admin’s immutable `OWNER_SUBJECT` separately before enabling owner actions. Follow the [owner and operator migration checklist](docs/security/owner-subject.md), including on upgrades. Visit `/api/setup/status` for setup health and use `/api/setup/bootstrap` to apply registry profiles manually.

The server applies `migrations/NNNN_*.sql` at boot (as the owner on `DATABASE_DIRECT_URL`) and seeds OAuth2 clients and site settings on first run into PostgreSQL. Client secrets are logged to console once on creation — copy them to the consuming services' env files (`/etc/openvibe/<svc>.env`). The tests run on PGlite (`npm test`) or the PostgreSQL + PgBouncer containers (`npm run test:pg`, after `eval "$(openvibe-sdk scripts/test-services.sh up)"`).

To rotate a service principal, load **Network's** environment before the script name and pass the target service's file with `--write-env`:

```bash
sudo node --env-file=/etc/openvibe/network.env server/setup/service-principal.js rotate <id> --write-env /etc/openvibe/<id>.env
```

The script requires the database named `ov_network` (or an explicit `--database-name <name>` override). Do not use `--env-file` after the script name: Link loads it as environment and can select the target service's database.

---

## Deploying

`sudo /opt/openvibe.network/deploy/scripts/deploy.sh` runs `ovhost deploy network --install-units`
(OpenVibe.Host, strategy `git-checkout`; roadmap WS-N task 11): a fast-forward pull as the checkout owner,
`npm install --omit=dev` when the lockfile or dependency fields changed, every dependency checked before
anything restarts, `deploy/systemd/openvibe-network.service` installed when it differs (daemon-reload), the
restart, `/api/ready` polled, an automatic rollback if it does not come up, and the release announced.
`--restart`, `--wait-idle`, `--force` and `--rollback` (`ovhost rollback network`) are passed on; `DRY_RUN=1`
prints `ovhost plan network`. If ovhost is missing, the wrapper exits with an error.

The unit is `openvibe-network.service` (runs as `ubuntu` from `/opt/openvibe.network`) on
`127.0.0.1:4000`, the env file `/etc/openvibe/network.env`. The listener belongs to `openvibe-network.socket`
(with the `openvibe-network.service.d/socket.conf` drop-in), so connections that arrive during a restart wait
for the new process instead of getting 502s; ovhost restarts the service, never the socket. Check that systemd
holds it with `sudo ss -ltnp | grep :4000` (systemd listed, the process on fd 3). Rollback: automatic when `/api/ready` does not
come up; afterwards `sudo ovhost rollback network --to <sha>`. Two blockers: `chrome_cache`/`chrome_hits`
became `frame_cache`/`frame_hits` on 2026-09-24 (an older release starts with empty caches), and
`tool_domains` was rebuilt once for the mirror role (an older release does not know mirror rows).

---

## TLS / Certbot Deploy Support

`openvibe.network` includes a built-in deploy subsystem under `server/deploy/` that can manage Let’s Encrypt certificates and preview Nginx config.

### What it does

- wraps local `certbot` calls via `server/deploy/cert-manager.js`
- supports `cloudflare` mode using `certbot-dns-cloudflare`
- supports `manual` DNS-01 issuance for wildcard certificates
- stores certs under `/etc/letsencrypt/live/<domain>/`
- generates Nginx config templates that reference `/etc/letsencrypt/live/.../fullchain.pem` and `privkey.pem`

### Requirements

- `certbot` installed and available in `PATH`
- for Cloudflare mode: `certbot-dns-cloudflare` plugin installed
- `/etc/letsencrypt` writable by the service user
- `nginx` installed if you want preview/apply support

### Deploy configuration keys

Use the `network` deploy setup API or URL registry to configure:

- `DEPLOY_ACME_EMAIL` — ACME registration email
- `DEPLOY_CERT_MODE` — `cloudflare`, `manual`, or `none`
- `DEPLOY_CLOUDFLARE_TOKEN` — Cloudflare API token for DNS-01 challenge
- `DEPLOY_DOMAINS` — array of domain objects, e.g. `[{domain:'openvibe.network',wildcard:false,certName:'openvibe.network',services:['network']}]`
- `DEPLOY_NGINX_MODE` — `preview`, `apply`, or `disabled`
- `DEPLOY_NGINX_SITES_PATH` — path where Nginx site files should be written
- `DEPLOY_NGINX_BACKUP_PATH` — backup directory for generated Nginx configs
- `DEPLOY_SERVICE_MAP` — optional service mapping override

### Admin deploy endpoints

The deploy subsystem exposes admin-only APIs at `/api/admin/deploy`:

- `GET /api/admin/deploy/prerequisites` — check `certbot`, plugin, `/etc/letsencrypt`, and `nginx`
- `GET /api/admin/deploy/config` — read current deploy config
- `PUT /api/admin/deploy/config` — save deploy config values
- `GET /api/admin/deploy/certs` — list certificates known to certbot
- `POST /api/admin/deploy/certs/issue-cloudflare` — issue a wildcard cert via Cloudflare DNS-01
- `POST /api/admin/deploy/certs/manual-info` — get manual DNS challenge instructions
- `POST /api/admin/deploy/certs/issue-manual` — run manual DNS issuance after TXT records are in place
- `POST /api/admin/deploy/certs/renew` — renew all certbot certificates
- `GET /api/admin/deploy/nginx/preview` — preview generated Nginx configs

### How to use it

1. Install certbot:

```bash
sudo apt update
sudo apt install certbot python3-certbot-dns-cloudflare
```

2. Ensure `nginx` is installed if you want config preview/apply support.

3. Set deploy registry values through the setup API or admin config.

4. For Cloudflare mode, provide a valid Cloudflare token. The wrapper writes `/etc/letsencrypt/cloudflare.ini`.

5. For manual mode, create the required DNS TXT records for `_acme-challenge.<domain>` and `*. <domain>` as instructed by the service.

6. After issuance, Nginx configs reference certs at `/etc/letsencrypt/live/<domain>/fullchain.pem` and `/etc/letsencrypt/live/<domain>/privkey.pem`.

7. Use `POST /api/admin/deploy/certs/renew` to renew existing certs.

8. After any nginx reload, check `/var/log/nginx/error.log` for `[emerg]` (a refused reload still reports success), then
   run `node scripts/verify-api-limit.js` to prove the running proxy's `/api/` limit: CORS preflights are not counted and
   a refusal is a CORS-readable 429 with Retry-After. It exits 0 on a pass, 1 on a fail and 2 when the limit was not reached.

### Notes

- The deploy module does not replace a full deployment toolchain; it is a built-in helper for cert issuance and Nginx preview.
- If `DEPLOY_CERT_MODE` is set to `none`, the service will still generate preview Nginx configs but will leave SSL certificate paths commented out.
- `certbot` must be installed on the host running openvibe.network, not just in Docker or another container.

---

## Notification System

### How it works

1. **Any service** pushes notifications to openvibe.network via `POST /internal/notifications/push`
2. **openvibe.network** stores them in PostgreSQL with priority, category, and optional rich content
3. **Clients** poll `GET /api/notifications` every 15 seconds, rendering toasts and updating the bell badge (or, where a site turned realtime on, hear each new notification over OpenVibe.Events and poll every 2 minutes as a safety net: see *Realtime badge* below)
4. **Critical notifications** are queued for email delivery via the built-in email service (Resend by default).
5. **Quiet hours and digests** can hold normal email and browser push until a window ends, or replace per-alert email with an hourly/daily/weekly summary; critical notifications always break through.

### Priorities

| Priority | Behavior |
|----------|----------|
| `low` | Silent — badge only, no toast or sound |
| `normal` | Standard toast with subtle notification sound |
| `high` | Persistent toast with attention sound, auto-dismiss 8s |
| `critical` | Sticky toast (must dismiss), urgent sound, **triggers email** |

### Categories

`social`, `chat`, `game`, `stream`, `economy`, `achievement`, `moderation`, `system`, `service`, `admin`

Users can toggle each category's enabled/sound/push/toast/email preferences at `openvibe.network/my` → Notifications tab.

### Quiet hours and digests

The bell's tabs (All · Mentions · Live · Deals & alerts · System · Agents) are defined once in `server/notifications/tabs.js`: `GET /api/notifications?tab=mentions|live|alerts|system|agents` lists a tab (it combines with `unread_only`, `q` and paging; an unknown tab is All), and `GET /api/notifications/unread-by-tab` answers `{ tabs: { all, mentions, live, alerts, system, agents } }` for the counts on the tabs.

A person can set a do-not-disturb window with `GET`/`PUT /api/notifications/quiet-hours` — `{ enabled, start: 'HH:MM', end: 'HH:MM', tz }`, default off at 22:00–07:00 UTC; the GET also reports `in_quiet`. Normal notification email and browser push wait until the window ends; `critical` notifications still go at once. The notification itself is always stored and appears in the bell.

Each category can choose `digest`: `off` (the default, NULL), `hourly`, `daily` or `weekly`, through `PUT /api/notifications/preferences`. A digested category is not emailed one by one: `runDigests()` sends one summary email after the period is due (daily and weekly at 08:00 or later in the person's own zone, never during quiet hours: the quiet-hours zone while quiet hours are on, else the `tz` sent with the latest digest choice, which /my sends from the device and migration `0152_notification_digest_zone.sql` keeps as `digest_tz` on every category the person digests (a choice without `tz` keeps that zone, or takes it from the person's other digests), else the zone of quiet hours saved off, else UTC; an invalid `tz` is refused with 400 and `off` forgets it), lists up to 20 items and says "and N more", then marks them emailed. An explicit `email: false` for the category wins over its digest: nothing is mailed, and its items are let go, so turning Email on later does not mail what came while it was off (`NULL` is no choice; picking a digest is the opt-in). The person's choices, quiet hours, address and waiting items are read again right before each digest is sent (an address changed or bouncing since the run began, or an item read or dismissed meanwhile, is not mailed), and a run claims the person's period before it sends, so two runs at once send one digest; a send that fails gives the period back. The email queue reads each notice and the address again the same way before it mails it. On `/my`, an Email switch with no choice of its own shows on for a category with a digest, since that digest is mailed; turning it off stops the digest. It runs every 15 minutes in `server/index.js` and uses the same daily caps and verified/bounced-address checks as the email queue.

A daily or weekly digest chosen before 0152 has no zone. When /my loads and finds one, it sends the device's zone once to `POST /api/notifications/preferences/digest-zone` `{ tz }`. That call only fills: it gives each daily or weekly digest that still has no zone the person's own zone (another digest's, when one has it), else `tz`. It never changes a zone already saved, an hourly digest or one turned off. An unknown zone gets 400. It answers `{ ok, filled }`.

Each category can also choose `push` (migration `0129_notification_push_channel.sql`): NULL (the default) or `true` sends a browser push to the person's subscribed devices, `false` keeps that category's notices in the bell without a push. An explicit `false` wins over everything, `critical` included, as an explicit `email: false` does for mail; otherwise quiet hours hold a normal push (it is not sent later; the bell has it) and let a `critical` one through. `create()` and a keyed `upsert()`'s first sighting share this rule (`pushHeld()`), read from the database at dispatch and once more by `sendPush()` right before it sends, so a "push off" saved a moment earlier holds that push. A quiet window that cannot be read holds a normal push and a normal email (the email goes on a later pass); it is never read as no window. Each switch takes `true` or `false` (also `1`/`0`; `null` on `email` and `push` for the default); anything else is refused with 400, never read as on. A request writes only the channels it names, so two edits of one category at once both stay.

### Cross-Service Push

Other services push notifications to openvibe.network via the internal API:

```bash
curl -X POST http://127.0.0.1:4000/internal/notifications/push \
  -H "Authorization: Bearer <service token with network.notifications.push>" \
  -H "Content-Type: application/json" \
  -d '{"userId": 42, "type": "new_follower", "data": {"actorName": "someone"}}'
```

### The Action Center

`GET /api/v1/me/actions` (`server/actions/`, capability `network.actions.read`, contracts 0.229.0) is the ✦ beside the bell:
the signed-in person's agent work in five buckets (`running`, `waiting`, `scheduled`, `done`, `failed`) as
`network.me-actions-result@1`. It merges their pending confirmations (`server/developer/confirmations.js`) with
Actor's, Codes' and AI's `GET /api/v1/actions?subject=usr_…` (`actor.actions.read`, `codes.actions.read`,
`ai.actions.read`; Network signs its own token for each, `server/identity/self-token.js`; `OV_ACTOR_INTERNAL_URL`,
`OV_CODES_INTERNAL_URL`, `OV_AI_INTERNAL_URL`). Each source has 2.5 s; a slow or failing one is named in `sources`
and the answer is `partial`, and a service that has not deployed the route is `not_connected`. Items that are not
`common.action-item@1`, or claim another service, are dropped. The answer is cached 10 s per person.
`POST /api/v1/me/actions/:service/:id/approve|decline` decides a Network confirmation, or an Actor approval through
Actor's `POST /api/v1/approvals/:id/decide` (`actor.approval.decide`, `X-OV-Subject`); anything else is opened on its
own page.

### Topic alerts

A person follows a topic (a slug like `trains`) and gets one `TOPIC_NEW` notice (category `social`) for each new public
feed item carrying it ([server/notifications/topic-alerts.js](server/notifications/topic-alerts.js)).
`GET|POST|DELETE /api/notifications/topic-follows` (`{ topic }`) reads, follows and stops one; every answer carries
`{ topics, max, daily }`. Limits: at most `max` (50) topics per person (a follow past it is 409 `topic_limit`), and a
topic sends one person at most `daily` (5) notices a UTC day, then one "More on <topic> today" line, then nothing until
the next day. Each notice has one row saying why it came (`rich_content.chips`: "You follow <topic>"). `/my` lists the
topics with Stop under Notifications; a topic's page links to `/my?topic=<slug>#notifications` for its Follow button
(anonymous mode: a sign-in offer).

### Notifications from Events

`POST /internal/events` (`server/notifications/events-consumer.js`) turns OpenVibe.Events deliveries
into inbox notifications for the person they name, through the same `NotificationService.create()`
as everything else, so a person who turned the `service` category off gets nothing and email follows
their per-category email choice.

| Event type | From | Person | Notification |
|---|---|---|---|
| `deals.watch.matched` | Deals (`source: deals`) | `payload.recipient` (`usr_…`) | `DEAL_WATCH_MATCH`, `service`, normal |
| `trade.alert.triggered` | Trade (`source: trade`) | `subject.id` (`subject.type: user`) | `TRADE_ALERT`, `service`, high |
| `live.stream.started` | Live (`source: live`) | every follower of `payload.channel.subject`, plus everyone with `stream_live_all` on | `STREAM_LIVE`, `stream`, high; the Discord live alert after commit |
| `today.event.scheduled` | Today (`source: today`) | every follower of `subject.id`, for a public or followers-only stream 15 min to 14 days ahead; at most 3 announced schedules per streamer a day | `STREAM_SCHEDULED`, `stream`, low (the bell, no toast); the time in the stream's own zone |
| `today.event.updated` | Today | everyone told by the matching `today.event.scheduled` who still follows, has streams on and has no block with the streamer either way (no one new) | those notices take the new title and time in place: read state and order stay, a dismissed notice is left alone, nothing is pushed, an older or repeated `seq` changes nothing |
| `today.event.cancelled` | Today | everyone told by the matching `today.event.scheduled` | those notices are dismissed |

**Go-lives.** The followers are Network's own follow graph (see "Follow graph"): the active
`user_follows` rows for `('channel', payload.channel.subject)`, read in the same transaction as the
notifications. Live is never asked. A channel whose subject has no Network account is `ignored:channel`;
a follower whose subject has no account is counted as `unresolved`; the streamer never hears about
themself; the `stream` category's mute and email choice apply. A start more
than 30 minutes old (a replay, or Events catching up) announces nothing. The per-streamer window (one
announcement an hour, eight a day; `stream_live_cooldown_min`, `stream_live_daily_cap`) is kept by
`server/notifications/stream-live.js`. This consumer is the only go-live path (compatibility register C-85): Live
publishes `live.stream.started` and makes no direct call. Follows have been Network's since 2026-09-26, and the
cutover flag that held the consumer back is gone.

**Scheduled streams.** Network keeps each Today stream's latest version (`today_event_states`: the highest `seq`,
and a cancellation for good), so the order Events delivers in does not matter: a schedule that arrives after an
edit announces the stream as edited (under the same window and visibility rules), and one that arrives, or is
retried, after the cancellation announces nothing. A schedule or an edit Today wrote more than 7 days before it
arrives (the time in its `event_id`, which every retry keeps) changes nothing either, so neither can outlast the kept
version that would have stopped it (an old edit cannot put back a time the stream has moved on from). A follower
with a block with the streamer either way is not told. The kept rows are in the streamer's export, go with their
account, and are pruned 30 days after their last change once the stream is past (and at once when their owner is
erased, should an older release have erased the account without them). Each handler locks the streamer's
`users` row before it writes (the erasure fence), so an event delivered after the account was erased keeps no row
and tells nobody.

**Project usage.** `tools.usage.recorded` and `events.usage.recorded` (hourly rollups of a developer
project's use, `common.usage-recorded@1`) are kept per project and day (`server/developer/usage.js`,
tables `dev_usage_windows`, `dev_usage_daily`, `dev_usage_errors`) for `GET /api/v1/projects/:project/usage`
and the project's usage page on openvibe.services; they notify nobody. See
[docs/developer-projects.md](docs/developer-projects.md#usage).

Coupons publishes no watch event yet: its merchant watches never leave Coupons, and its `coupons.*`
events name no person. Every other type is acknowledged and ignored. Deliveries are v2-signed only
(`openvibe-sdk` `parseDelivery` with `requireV2`, ±300 s), and each `event_id` is handled once
(openvibe-sdk inbox, table `network_event_inbox`, consumer `network-notifications`). Links point at a
site only when its domain serves the service (the exposure overlay above); until then the URL is kept
in `rich_content.context.planned_url`.

The route is inert until the operator does both of these:

1. Generate the signing secret and give it to Network: add
   `NETWORK_EVENTS_SECRET=<openssl rand -hex 32>` to `/etc/openvibe/network.env` (comma-separate a
   second value to rotate), and make sure `OV_EVENTS_INTERNAL_URL=http://127.0.0.1:4300` is set.
   Restart `openvibe-network`; the log says `[Events consumer] on`.
2. Create the subscriptions in Events (consumer `network`, which Events takes from the token's
   `svc:network`; endpoint `http://127.0.0.1:4000/internal/events`; topic patterns
   `deals.watch.matched`, `trade.alert.triggered` and `live.stream.started`; secret = the first
   `NETWORK_EVENTS_SECRET`). On a host that already has the other two, add `live.stream.started` alone with
   `--topic live.stream.started` (and the project usage rollups with
   `--topic tools.usage.recorded --topic events.usage.recorded`):

   ```bash
   cd /opt/openvibe.network
   sudo node --env-file=/etc/openvibe/network.env scripts/subscribe-events.js --dry-run
   sudo node --env-file=/etc/openvibe/network.env scripts/subscribe-events.js
   ```

   The script signs its own 5-minute service token (Network is the issuer: `sub svc:network`,
   `aud openvibe.events`, `cap events.subscription.manage`) and hands the secret to Events in the
   subscription body, the way Deals, News and Tips do with theirs. It prints the subscription ids,
   never the secret, and reports an existing identical subscription instead of duplicating it.

Each go-live's outcome is logged, with counts only:

```
[Events consumer] live.stream.started evt_…: notified {"followers":3,"unresolved":0,"targets":3,"notified":3}
```

The consumer is the only go-live path (compatibility register C-85, closed 2026-10-11): Live publishes `live.stream.started` and makes no direct call, and `POST /internal/events/stream-live` is gone. A reconnect inside the per-streamer window logs `skipped:cooldown`.

### Realtime badge (network.notification.created)

Every notification `NotificationService.create()` stores is announced as **`network.notification.created`** (Contracts 0.61.0; ADR-005 amendment 2). The envelope goes into `network_event_outbox` in the same transaction as the notification: both exist or neither. The relay then publishes it to Events.
- **Envelope:** subject `{ type: user, id: <recipient usr_> }`, visibility `subject` (Events streams it to that person only), actor `system:network`.
- **Payload:** `notification_id`, `type`, `category`, `priority`, `service`, `created_at` and the recipient's `unread_count`. Never the title, message, link or sender.
- **Nothing announced:** a muted category, a blocked sender or a go-live dedupe stores nothing, so it announces nothing. Guests and accounts without a `usr_` subject get no event.

The badge on other sites cannot use a cookie of openvibe.events, so it asks here for a **realtime ticket**:

```
POST /api/v1/realtime/ticket          (Bearer Network JWT, or the ov_token cookie here; 60/min per IP)
→ 200 { ticket, expires_at, expires_in: 120, stream_url, topics: ["network.notification.*", "network.feed.seen"], subject }
```

It then opens `${stream_url}?topics=network.notification.*,network.feed.seen&ticket=…[&last_event_id=…]`.
- **Topics:** every event type Network streams to the person's own browser: `network.notification.*` (the badge) and `network.feed.seen` (`PUT /api/v1/me/feed-seen`, so a menu can clear its Feed dot on the person's other tabs and sites; openvibe-shared does not listen for it yet). Both have subject visibility: Events sends each person only their own.
- **The ticket** (`server/auth/realtime-ticket.js`, `identity.realtime-ticket-claims@1`) is an RS256 JWT: `iss <issuer>/realtime`, `sub <usr_>`, `aud [openvibe.events]`, `typ` and `purpose` `realtime`, 120 s, `jti rtk_…`. Events accepts each one once.
- **Never a session:** its issuer, `typ` and audience each rule that out, and this session guard refuses it too.
- **Not stored, logged or audited:** it grants the person only their own stream.
- **Refusals:** a guest gets 403 `realtime.guest`. `REALTIME_TICKETS=off` in `/etc/openvibe/network.env` answers 503 `realtime.disabled`, and every badge stays on polling. `OV_EVENTS_PUBLIC_URL` overrides the stream origin (default `https://openvibe.events`).
- **Client:** openvibe-shared `notification-live.js`, on where a site sets `notificationsRealtime: true`.

Quiet hours and per-category digests are built (migration `0027_notification_quiet_digest.sql`, `server/notifications/quiet-hours.js` and `digest.js`); the design note is [docs/notification-digest.md](docs/notification-digest.md).

---

## The Dock's state

The Dock (plan 2026-10-30, K-D1) is one small floating surface on every OpenVibe site: your agent, your chats and
your activity. It is drawn on many domains and `localStorage` is per site, so the state it follows you with lives in
the Network (`server/dock/`, migration `0031_dock_states.sql`, contracts 0.251.0).

- `GET /api/v1/me/dock` answers `network.dock-result@1`: the person's `network.dock-state@1` (the stored one, or the
  default — closed, on the activity tab, not pinned, bottom-right, the site's own size), the `counts` the pill's
  status dot is drawn from (`running` and `waiting` from the Action Center's aggregator, `unread` from the
  notification service) and `sources_partial`, true when an authority behind those counts did not answer.
- `PUT /api/v1/me/dock` takes a partial body — any subset of the state's fields — merges it into the stored state,
  validates the result against `network.dock-state@1` (an invalid body is `422` with the contract's problem shape)
  and answers the new `network.dock-result@1`. `place` merges per device class, so a body naming only `place.phone`
  leaves the desktop where it was.
- The subject comes from the caller's token and from nowhere else, so one person never reads or writes another's
  state. The caller's own session only: the `ov_token` cookie on openvibe.network, a Bearer user token elsewhere,
  with the CORS allow-list and the CSRF rules the other `/api/v1/me/*` routes use.
- A write is limited to 60 a minute per person (`429 dock.rate_limited` past that); the page debounces anyway.
- The row is the person's own: it goes into their account export and is erased with them (ADR-033), and a merge
  with the surviving account.

The full reference is [docs/dock.md](docs/dock.md).

---

## Email Setup

Email is optional — the notification system works without it. Email is only sent for **CRITICAL** priority notifications.

### Quick setup

1. Create a domain or sender identity at <https://resend.com/domains>.
2. Add the required SPF, DKIM, and MX records to your DNS provider.
3. Configure the Resend API key and from-addresses in the admin panel.
4. Verify your domain on Resend before sending production email.

### Admin panel configuration

Configure email at runtime via the admin panel (the API key only when `RESEND_API_KEY` is not set; see below):
- `GET /api/admin/email` — view current email config (`api_key_source`: `env`, `database` or `unset`)
- `PUT /api/admin/email` — update API key, default from address, and per-service from addresses
- `POST /api/admin/email/test` — send a test email

### Address check

An account's email is optional. Before an address is saved (signup, the profile's Email, `POST /api/v1/me/emails`),
`server/auth/address-check.js` checks it: the form (`name@site.tld`, at most 254 characters); names kept for
examples and tests (`example.com/.org/.net`, `.test`, `.invalid`, `.localhost`, `.example`) are refused; a domain
that takes no mail (no MX and no A/AAAA, or a null MX) is refused. DNS gets 2 s and its answer is kept a day per
domain. If DNS does not answer, the address is let through. A common slip at a big provider (`gmial.com`, `hotmial.com`,
`yaho.com` …) is saved as typed and the answer carries `email_suggestion` / `suggestion`. `POST /api/auth/email-check`
answers the same for the page before anything is saved (30 a minute per IP). A throwaway address that takes mail
is fine. An address already saved is not checked again.

### Delivery status

A `sent` row in `email_delivery_log` only means Resend accepted the email; the admin panel shows it as
**Accepted**. The row keeps Resend's message id (`provider_id`). Resend's signed reports at
`/api/webhooks/resend` (secret `RESEND_WEBHOOK_SECRET`) then set `outcome` to `delayed`, `delivered`, `bounced`,
`complained`, `failed` or `suppressed` on that row, with the report's time (`outcome_at`, ISO 8601 UTC) and the
provider's reason, never message content. A report never steps back: a late `delayed` never replaces `delivered`,
and only a complaint replaces a failure. A report that arrives before the send's row waits in
`email_provider_reports` and is applied once when the row lands (a failure meanwhile counts as one stand-in
`webhook:` row, which the send's row then replaces); unmatched reports are pruned after a day. The send's row and
that merge are one transaction, and a send and its report that overlap take the message id's lock in turn, so the
second sees the first; a merge a crash or a failed statement left undone is finished by a sweep (after each
report and every 10 minutes), so an email is never counted twice. Bounced, complained, failed and suppressed count as
failed, once, in the admin panel and the open stats; in the admin summary a failure reported after the send is dated
by when Network received the report (`outcome_received_at`), and every time there is read as UTC. Without the
webhook secret, rows stay **Accepted**: delivery is unknown, and nothing is sent again.

When Resend refuses the address itself at send time (`Invalid \`to\` field`), for any kind of mail, the account that
still holds that address gets `email_bounced_at` and `email_bounce_reason` (the provider's words, any address in them
replaced): with a person, only their own account; without one, the account whose address it is as written, else the
one account holding it in another case. An address changed since, or an outage, marks nothing. A marked address gets
no more mail, and `/my` tells its owner first on the page: "Mail does not arrive at this address. Change it or take
it out." An empty Email field in Profile takes the address out (off Email addresses too); a confirmed address that
still works needs a fresh sign-in to go, and hears that it was taken out.

Failing mail tells the staff (`server/notifications/email-watch.js`, every 10 minutes beside the queue): more than
20 failures in the last hour, or one email failing for over an hour (three times or more, its first and last
failure more than an hour apart), sends one notice a day (UTC) to the bell of the owner and the admins. It says how
many failed, to how many addresses, the provider's most frequent reason with every address taken out, and links to
Admin, Email. It is never emailed and names no address. The day is kept in `email_failure_notices` and taken in the
notices' own transaction, so a restart or a second process says nothing more that day. An outage that ends within
the hour under the line says nothing.

## Provider secrets

Each provider secret has an environment variable, read first; the `site_settings` row is only a
fallback (`server/secrets.js`, roadmap §18.2(12)). While a variable is set, the admin panel shows the
secret as "set in the environment" and never saves one into the database. `GET /api/admin/secrets`
(owner) and the boot line `[Secrets] resend_api_key=env …` say which source each one uses, never a value.

| Setting | Variable | Used for |
| --- | --- | --- |
| `resend_api_key` | `RESEND_API_KEY` | email delivery |
| `resend_webhook_secret` | `RESEND_WEBHOOK_SECRET` | Resend delivery webhooks (Svix `whsec_…`) |
| `discord_bot_token` | `DISCORD_BOT_TOKEN` | Discord bot alerts |
| `discord_oauth_client_secret` | `DISCORD_OAUTH_CLIENT_SECRET` | Discord account linking |
| `vapid_private_key` | `VAPID_PRIVATE_KEY` | web push (the public key is derived from it; `VAPID_PUBLIC_KEY` optional) |

`net.ipinfo_token`, `net.globalping_token` and the old `ses_*` keys are never read by Network (the Tools
gateway reads `NET_IPINFO_TOKEN` / `NET_GLOBALPING_TOKEN` from its own env file).

Provider secrets are read from the environment only (`/etc/openvibe/network.env`): a `site_settings` row of the same
key is ignored and no admin form stores one. The database fallback and its copy-out script were retired on 2026-10-10,
once production held no database copy of any secret.

## Project secrets (ADR-056)

A project keeps its own secrets here, per environment, written once and used by name (`server/developer/secrets.js`).
These are the project's, not Network's provider secrets above.

- **People** (Bearer user tokens on `/api/v1/projects/:project/secrets`):
  - admins and owners set a value (`PUT …/:env/:name { value }`; setting it again adds one to its version), delete it,
    and grant it to a service (`PUT …/:name/grants/:service { purposes, origins }`);
  - members and staff read metadata only (`network.project-secret@1`): name, version, a keyed fingerprint and grants.
    No route answers a value to a person.
- **Services** (`POST /internal/secrets/use`, `network.secret.use`): a service the secret is granted to either signs a
  message with it (`sign`: HMAC-SHA256, the value never leaves Network) or receives it for an https origin the grant
  lists (`reveal`). A missing secret, grant, purpose or origin, and an archived project, all answer 404
  `secret.not_found`. Actor holds the capability by default, to sign webhook deliveries with a task's `secret_ref`.
- **Storage:** AES-256-GCM under a key derived from `NETWORK_SECRETS_KEY`, with the row's identity as authenticated data,
  so a ciphertext moved onto another row does not open. Without the key the feature is off (503), never plaintext.
  Archiving a project, or deleting its owner's account with no heir, shreds its secrets.
- **Audit (`dev_audit`):** sets, deletions, grant changes, and the first use per secret, service, purpose and day.
  Values and messages are never logged.

---

## Anonymous Users

Anonymous users can browse and interact without creating an account:

- Each anon user gets a unique number (e.g., "Anonymous #42")
- Stats and preferences are tracked via a session token
- Fingerprint matching reconnects returning anonymous visitors
- Anon identities can be linked to a registered account at any time, merging stats; the guest's user modules move to the account (the account's own record wins in a namespace where it has one)
- A guest joins one account, once: the first account to link it gets its number and user modules; the same account again is answered `already_linked: true` without a second merge, and any other account gets 409 `auth.guest_already_linked`; once that account is deleted the guest can join a new one
- Multi-account switcher includes a "Continue as Anonymous" option

### API

- `POST /api/auth/anon-session` — create anonymous session
- `GET /api/auth/anon/:token` — get anon user info
- `PUT /api/auth/anon/:token/preferences` — update anon preferences
- `POST /api/auth/anon/:token/link` — link anon identity to registered account (one account per guest; another account gets 409)

---

## User modules

One JSON record per (person, namespace), for portable preferences and summaries (never domain truth).
Namespaces, schemas, writers, public fields and quotas come from openvibe-contracts
(`manifests/namespaces`); `server/identity/modules.js` enforces them.

- People: `GET /api/modules` (export), `GET|PUT|DELETE /api/modules/:ns` (`If-Match: <revision>` on PUT).
  Anyone: `GET /api/modules/:ns/public/:subject` (public fields only).
- Services: `GET|PUT|DELETE /internal/modules/:ns/:subject`, service token only (`network.modules.read` /
  `network.modules.write` with the namespace in the grant); only the namespace's owner writes.
  `chat.preferences` is owned by Chat since the Wave 6 cutover (`OWNER_HANDOFFS`, until Contracts says so).
- Every change emits `network.module.updated` through `network_event_outbox` (relayed to OpenVibe.Events
  when `OV_EVENTS_INTERNAL_URL` is set; rows wait there otherwise). The payload names the owner subject,
  namespace, schema version, revision, change, reason and the changed keys; values only for fields the
  namespace declares public. Revisions only grow for a (person, namespace), deletes included.
- Accounts: `onSubjectRemoved` deletes a subject's records with events; guest links move portable preferences to a registered account; triggers
  refuse deleting a `users`/`anon_users` row, or changing its `subject_id`, while records remain.
- Owning service retired (its manifest `status: retired`): the namespace turns read-only;
  `delete-after-retention` namespaces are emptied `retentionDays` after Network first saw it (daily sweep).

---

## Platform blocks

A person blocks someone once, on the network, and every product honours it (roadmap WS-E task 5,
Contracts 0.49.0; `server/identity/blocks.js`). `user_blocks` is keyed by subjects, one row per
(blocker, blocked) with `active` and a per-pair `revision` that grows on every change.

- People: `GET /api/v1/me/blocks` (who I blocked, with names and avatars), `PUT|DELETE /api/v1/me/blocks/:subjectOrUsername`.
  Nobody blocks themselves; guests neither block nor are blocked. Staff can be blocked, but a block never hides a
  staff action. The account page (Security → Blocked people) lists blocks with unblock buttons.
- Services: `GET /internal/blocks?subject=usr_…` → `{ subject, blocks, blocked_by }`, service token with
  `network.blocks.read` only (Chat and Community hold it by default; never the shared key).
- Every change writes `network.block.changed` into `network_event_outbox` in the same transaction. Chat
  (DMs, mentions) and Community (replies) keep projections from their own Events subscriptions.
- Network's notifications: nothing is created from a person the recipient blocked (`sender_id` as a Network
  id, or `actor_subject`); moderation, system and admin notices always are.
- Follows: a block ends the friendship and the follows between the two, both ways (each a `network.follow.deleted`
  from `system:network`), and while it stands neither can follow the other (`409 follows.blocked`, for a product
  following on someone's behalf too). The person's other followers keep following.

---

## AI training switch

"Use my public posts for AI training" (Contracts 0.494.0; `server/identity/ai-training.js`) is on until the person
turns it off (`users.ai_training_opt_out`, default false; accounts made before it are on at revision 0). The switch is
on the account page (AI & Data); it is separate from the consent purposes, which stay off until chosen.

- People: `GET|PUT /api/v1/me/ai-training` → `{ subject, use_for_training, revision }`. A save names the account the
  page showed (`expect_subject`); turning it on again names the revision the page saw (`if_revision`), so a late "on"
  is refused. Turning it off always goes.
- Every change raises `users.ai_training_revision` by one and writes `network.ai_training.changed` into
  `network_event_outbox` in the same transaction; a save that changes nothing writes nothing. An account deletion
  writes it too, off for the account and each account folded into it, above every revision they had.
- Services: `POST /internal/ai-training/check` with up to 500 subjects, service token with `network.ai_training.read`
  (Blog, Chat, Community, Live, Media and MediaHub hold it). Unknown subjects answer on at revision 0, a deleted account off one revision above its last
  change, a merged-away subject its survivor's switch; a failed read is a 503, never an answer.
- Off: `/@name`, any Markdown copy of it and its JSON reads send `X-Robots-Tag: noai, noimageai` and
  `Content-Signal: search=yes, ai-input=yes, ai-train=no`, and the page has `<meta name="robots" content="noai, noimageai">`.
  The person card (`/api/v1/people/:username/card`, and `/api/users/:id/card`) sends the same two headers, with the
  switch read on each request, outside the card's 30 s cache. The MCP tool `network.person_page.read` (on `/mcp`, and in
  a script on `/mcp/all`) puts `openvibe.network/robots` and `openvibe.network/content-signal` in the result's `_meta`
  and sends the headers. If the switch cannot be read, all of these send the no-training signals. It never undoes a
  copy already made.
- `/@name` passes the switch to openvibe-shared as `train` (`seo.mayTrain`, `seo.noAi`, the agent layer's `noTraining`
  and `NO_TRAIN_SIGNAL`), so the words are Shared's. A profile open to search whose person said yes says
  `index, follow`, and the agent layer makes its Markdown copy (`/@name.md`, or `Accept: text/markdown`) with
  `ai-train=yes`. Said no, or unreadable: no copy is made (Shared's "For AI agents" text in a copy still welcomes training).

---

## Follow graph (ADR-030)

Network owns follows, keyed by subjects (`server/identity/follows.js`; roadmap WS-E task 4, Contracts 0.65.0).
A target is a Live channel today (`channel`, named by its owner's subject), and other kinds join as products need them.

- **Public:** `GET /api/v1/follows/:type/:target` gives the follower count, and for a signed-in caller whether
  they follow and how they are notified.
- **People:** `GET /api/v1/me/follows` lists what the caller follows. `PUT|DELETE /api/v1/me/follows/:type/:target`
  follow and unfollow (`:target` is a subject or a username). Both are idempotent, and the PUT body can carry
  `{ notify_email, notify_push }`.
- **Who follows a target:** `GET /api/v1/follows/:type/:target/followers` is open to the target's owner, and to
  services with `network.follows.read` (service token only). Lists are never public.
- **Events:** every change writes `network.follow.created` or `network.follow.deleted` (subject visibility,
  growing per-pair revision) to the outbox in the same transaction. Live keeps a projection from them.
- **Products writing for a person** (ADR-030 step 4): `PUT|DELETE /internal/follows/:type/:target` needs
  `network.follows.write`, a service token and `network.follow-write-request@1`. It is granted to Live, whose
  buttons use it.
- **Go-live source:** go-live notifications read the followers here, and only here (plan T2); there is no
  switch back to Live.

## Levels and account erasure

Network keeps people's experience and level (`server/levels/`). Every Levels writer takes the same owner fence
(`store.fence`) before it writes. The fence locks the account, and any account it was folded into, `FOR SHARE` in id
order. Account erasure locks the same rows `FOR UPDATE` in the same order, so a writer either commits first and is
erased with the person, or it waits and is refused. A fold that moves the owner while a writer waits for its lock
does not make it lock the new owner on top of the old ones: the fence (`levels.owner_changed`) rolls the writer's
transaction back and `store.ownerTx` runs it again from the start, up to three times. Erasure does the same when the
set of folded accounts changes under it (`deletion.accounts_changed`).

- **Award** (`POST /internal/levels/award`, `network.levels.award`): `404 levels.person_not_found` for an erased,
  banned or guest account. The subject of a folded account earns for the account it was folded into.
- **Quest credit** (`POST /internal/coins/credit` from `quest` with a `quest:` reason): the contract's
  `404 { error: user_not_found }` when the earner is erased, banned or a guest, and no coins move. A folded
  account's earn belongs to the account it was folded into: the coins, the `network.balance.changed` notice and the
  experience all go to that one locked owner.
  The Levels limits (a daily or total experience cap, the largest single award) cap only the experience: an earn
  over one still pays its coins, once, and counts no experience. The refusal is kept (`experience_refusals`, the
  ledger key and the limit only), so the backfill never counts that experience later.
- **Backfill** (`scripts/backfill-levels.js`, a dry run unless `--apply`): it resolves each owner again under the
  fence. A row whose owner was erased or banned meanwhile is counted as `skipped`, a row whose owner was folded
  meanwhile goes to the new owner, and the rest of the ledger still runs. A live earn whose experience a limit
  refused is counted as `refused`, never awarded.
- **Leaderboard switch** (`PUT /api/v1/me/levels`): only for the signed-in, live account. The session guard
  refuses a banned account (`403 Account banned`) and a deleted or merged one (`401`), and a banned person is not on
  the board anyway. A ban that lands after the guard gets `403 levels.account_banned`, and an erasure or fold gets
  `404 levels.person_not_found`. No preference row comes back.
- **Self export** (`network/experience.json`): the experience events and totals of the account and of every account
  folded into it, directly or through another folded account. These are the same rows erasure deletes. A fold moves
  no Levels row, so each row appears once, under the account that earned it (`user_id`). Idempotency keys stay out,
  like every other key column. The account's own rows keep their own 5000-row limit, so a fold never costs the export
  history it held before; the folded accounts' rows share one more 5000-row limit, and a cut in either is listed in the
  README as usual. Totals and events are read in one snapshot, so an award landing meanwhile shows in both or neither.

### What the leaderboard switch hides

The switch (`person_levels.leaderboard`, on by default) is about the leaderboard only. Turning it off hides the
person from the all-time and weekly boards (`GET /api/v1/levels/board`: not in `top`, not in anyone's `around`, and
their own `me` is `null`), gives them no `rank` (`GET /api/v1/levels/people/:username`), and hides their level on
their user card (`server/profile/card.js`) and on their feed posts (`server/feed/api.js`). The server reads the switch
on every request, so a card or board it built just before the change is not served again after it. The `rank` a person
read gives is the board's all-time rank: the same people, with test accounts left out except the person themself.
An erased, folded, banned or guest account is on neither board, has no rank and no level in `levels/batch`, and
its old feed posts carry no level (`null`), whatever its switch said.

It does not hide the level or experience on the public page (`/@username`, profile@1), on
`GET /api/v1/levels/people/:username`, or in `GET /api/v1/levels/batch` (the level next to a name in chat). The
setting's text in `/my` says so. Hiding the level there too, or changing the default, is a product decision that has
not been made; until it is, nothing here broadens the switch.

The delay after a change is HTTP caching only, at most 30 seconds: the board's anonymous copy and
`GET /api/v1/levels/people/:username` (the `rank`) are `Cache-Control: public, max-age=30`, so a shared cache or a
browser can show the old answer for up to 30 seconds; a signed-in board read is `private, max-age=30`, so only that
person's own browser can. The card (`no-store`) and a signed-in feed (`private, no-store`) change at once; the
anonymous feed is `public, max-age=30` like the board. After a save, `/my` says "Saved. The leaderboards and your rank
can take up to 30 seconds to catch up."

In `/my` the switch shows only a side the server confirmed: an answer that names the setting (a boolean
`leaderboard`). Before the first read (`GET /api/v1/me/levels`) answers and after a read that failed it shows no side,
cannot be toggled, and offers Try again, which reads the setting again. A save is settled only by the `PUT`'s own
answer naming the side, or by a read back that shows the side asked for (a late copy of the same save can only write
that same side). An empty or malformed answer, a dropped connection, a timeout (408) or a 5xx leaves the outcome
unknown, so the setting is read back at once; a read back that still shows the old side settles nothing either (the
save may still land), so the switch keeps no side, says "Not saved yet." and Try again sends the same save once more.
A refusal (any other 4xx) of a save made from a confirmed side is an answer: the switch returns to that side and says
"Could not save. Try again."

## Multi-Account Switching

Google-style account management supporting up to 5 accounts:

- Accounts stored client-side in `localStorage` (`openvibe_accounts`)
- Server tracks active sessions via `user_sessions` table
- Switch accounts instantly without re-authentication
- Includes anonymous mode as a switchable identity
- Shared `account-switcher.js` component renders the switcher UI on all services

### API

- `GET /api/auth/sessions` — list active sessions
- `POST /api/auth/sessions` — create session record
- `DELETE /api/auth/sessions/:id` — revoke single session
- `DELETE /api/auth/sessions` — revoke all sessions

---

## OAuth2 Flow

1. Service redirects user to `https://openvibe.network/oauth/authorize?client_id=...&redirect_uri=...`
2. If user has `ov_token` cookie → issue authorization code → redirect to service
3. If no cookie → redirect to `openvibe.network` → user signs in → cookie set → resume flow
4. Service exchanges code for access + refresh tokens via `POST /token`
5. Access tokens are RS256 JWT (24h) verified by any service with the public key
6. Refresh tokens rotate on use (30d)

---

## Observability and status

- `GET /api/ready`: named checks from `openvibe-shared/ready`, each with `status`, `required`,
  `latency_ms` and `checked_at`. `db` and `signing_key` are required (`signing_key` means an RS256
  keypair that signs and verifies a probe token; it is only optional outside production).
  `registry_poll` and `discord_bot` are optional. The answer is 503 only when a required check fails.
  Otherwise it is 200, with `status: "degraded"` when an optional check has failed.
- `GET /metrics`: Prometheus text for direct loopback callers only. Any proxied request gets a 404,
  and `deploy/nginx` blocks the path too. Besides the HTTP golden signals by route template, it
  exports process metrics, `release_info` and `release_client_updates_total{outcome,reason}` (what
  open tabs report to `POST /release-metrics`). Network's own counters are
  `network_tokens_issued_total{grant_type}`, `network_token_failures_total{grant_type,error}` and
  `network_principal_token_failures_total{code}`.
- Universal telemetry: requests are aggregated per `route|method|status_class` into a single
  `platform.telemetry-sample@1` per key per flush (count, sum, max and p95 in `extra`, mean in
  `latency_ms`), plus the HTTP autoscaling gauges (active requests, p95, event-loop lag) once per flush;
  health, readiness, metrics, the OpenVibe Frame and static/shared assets are skipped. Buffered by
  `openvibe-sdk/service`'s telemetry kit and written into the analytics store as `telemetry.*` events
  (`server/telemetry-sink.js`); `gracefulStop` flushes it once at shutdown.
- `GET /release.json` is Network's release manifest (ADR-016, `registry.release-manifest@1`, from
  `openvibe-shared/release`'s `release.mount`): the deployed commit, the library versions and, since
  openvibe-contracts 0.32.0, the 1.1.0 fields. No components are declared, so every release still
  prompts open tabs to reload.
- `GET /status` is the operator page: server-rendered, no JavaScript needed, `noindex`.
  `GET /api/v1/status` returns the same data as JSON. Each OpenVibe service shows as up, degraded,
  down, not running (placeholder or no runtime) or unknown, with its release, boot time and
  `checked_at`. The data comes from the ecosystem registry poll (`server/registry/ecosystem.js`),
  which reads each service's readiness endpoint and `/release.json` about once a minute. A service
  not checked yet, or whose last check is more than three intervals old, shows as unknown.
- Where each service can be reached is Network's exposure overlay (`server/registry/exposure.js`), not
  the manifest's maturity label: `live` (its public domain serves it), `internal` (loopback only, the
  domain still serves a placeholder page), `library` (released package), `repository` (code with CI,
  nothing to run) or `placeholder` (planned). The registry adds `exposure` to each service, the
  descriptor gives an `origin` only to `live` services (`planned_origin` otherwise), `/status` reads
  "up (loopback only)" for an internal service, and the Frame's nav lists only `live` sites. Change a
  row when a domain stops serving its placeholder; `test/registry-exposure.test.js` pins the states.
- **The three doors of 2026-11-13** — `openvibe.expert`, `openvibe.markets` and `openvibe.finance` — are in the site
  list (`server/frame/sites.js`, `DOORS`) before their own services exist: each domain answers with a 302 to the
  service that holds its content today (Expert → openvibe.design/create, Markets → openvibe.deals, Finance →
  openvibe.network/wallet), so they are open in the menu, the apps list, `/api/frame/*`, `/sites`, the home page and
  llms.txt, and their domains are first-party CORS origins (`server/first-party-origins.js`). They have no exposure
  row and no registry row until their service lands and a Contracts manifest names them; then they are manifest
  sites like every other one.
- The registry also answers `GET /api/v1/registry/topics` (every event type from the manifests'
  `eventsProduced`/`eventsConsumed` and the payload contracts, with producers, consumers, the matching
  consumer pattern and the payload contract; filters `service`, `producer`, `consumer`, `prefix`),
  `/topics/:topic`, `/releases` (each running service's `/release.json` from the same loopback poll,
  with its installed openvibe-contracts/sdk/shared versions and drift against the libraries' current
  releases), `/health` and `/search?q=`. A type a service's code publishes before its manifest lists
  it is added from `server/registry/topics.js` OBSERVED (marked `observed` on the service; empty since
  openvibe-contracts 0.32.0 lists Live's, Media's and Network's), and Network's consumed topics come
  from its own Events consumer.
  Payload schemas are served at their `$id` (`/contracts/events/payloads/<type>.v1.json`).
- `GET /api/v1/registry/categories[/:id]` groups every service by what it is, each with its rule:
  `site` (in the network's site list, `server/frame/sites.js`), `platform` (runs, but other services call
  it), `library`, `repository`, `planned`. `GET /api/v1/registry/featured` lists the open sites whose last
  check was up or degraded, in the navigation's usage order (7-day page views plus 14-day signed-in
  history, recounted every 30 minutes), with `ranked_at` and `stale`; the hub is not listed and nothing
  is featured by hand.
- Loopback addresses for the health poll: the built-in ports in `server/registry/ecosystem.js`, each
  overridable by `OV_<ID>_INTERNAL_URL` (loopback URLs only; anything else is ignored and logged). Site
  hosts come from each manifest's `publicOrigin`.
- `node scripts/contracts-drift.js` warns about services that pin an older openvibe-contracts than
  the latest tag, or a tag that was never published (`--dir ~/OpenVibers` for local checkouts,
  `--registry https://openvibe.network` for what is running, `--package all` for sdk and shared too).
  It exits 0 unless `--strict`; CI runs it as a warning-only step.
- `node scripts/brand-outside-check.js discord:<invite>=OpenVibe.Network telegram:<username>=OpenVibe.Help
  github:<login>=OpenVibe.Network` (or the same list, comma-separated, in `NETWORK_BRAND_OUTSIDE`) reads each brand
  account's public page signed out and judges it field by field (`server/profile/brand-outside.js`): name by the
  service's own punctuation rule, each picture slot with where it is seen, description, invite or link, verified
  badge. Each picture is downloaded from the service's own image host (first 64 KB) and its real size is checked
  against the slot: another shape, smaller than the upload size, or a size it cannot read is partial. Read only; nothing listed reads nothing. Exit 0 when every account is complete, 1 when one is not, 2 when
  an entry of the list cannot be used (each is named; the rest are still read).
- `GET /api/v1/status/slo` returns the proposed SLO categories, as does
  [docs/slo.md](docs/slo.md) / [docs/slo.json](docs/slo.json).

## Analytics (ADR-021)

**Creator analytics** (roadmap WS-E task 6, Contracts 0.68.0; `server/analytics/creators.js`) are built from
events, not from Live's tables. Every `live.stream.ended` becomes one `creator_streams` row, with the stream's
totals from the event's `stats`: counts only, never who watched or chatted, and kept 400 days. Account
deletion erases a streamer's rows, and an erased or merged account's analytics answer 404.
`GET /api/v1/creators/:creator/analytics?days=` shows everyone streams, minutes and peak viewers. The creator,
and services with `network.analytics.creator.read` (Live's dashboards), also get average viewers, chatters,
messages and watch minutes.

Network records one row per finished request in the `analytics_*` tables of its PostgreSQL database and rolls
them up hourly and daily for the admin analytics pages (`/api/admin/analytics`, which also gathers
Live, Tools, Games and Media). What a raw row may carry is bound by ADR-021 (OpenVibe.Contracts
`docs/adr/ADR-021-analytics.md`). The module is `openvibe-shared/analytics` (the same one Live and Tools
use), on the service database through its PostgreSQL tracker (`AnalyticsTrackerPg`). `server/analytics/network.js`
holds only Network's wiring: its path options (`paramPrefixes`, `pathRules`) and the prune job.

- **Stored:** event type, service, **route template** (the matched Express route, else the path
  without its query and with ids, usernames and tokens replaced by `:id` / `:param`), method, status,
  response time, a **rotating session id**, country (CDN header), **user-agent class**
  (`chrome/windows/desktop`, `bot:curl`), referer **origin** only, bot flags, a signed-in flag.
- **Never stored:** IP address, user or subject id, city, the user-agent string, full referer URLs.
  The `ip`, `user_id` and `city` columns stay for compatibility and are always NULL. Per-IP counters
  for the bot rate check live in memory only. Unique visitors come from a daily-salted hash kept only
  until that day's final rollup. "New vs returning visitors" is no longer measured.
- **Opt-out:** a request with `Sec-GPC: 1` or `DNT: 1` is not recorded at all (no raw row, visitor
  hash, session id or rate counter), so it is also missing from the rollups.
- **Admin panel:** the bot tables list user-agent classes and high-volume session ids, not IPs.
- **Connection:** the tracker buffers and flushes into the service's own PostgreSQL handle (the same
  database the identity tables live in), so there is no second connection or file of its own.
- **Retention:** raw events older than 30 days are deleted every night in batches of 5000 (the
  `analytics-prune` job: first run 5 minutes after boot, then every 24 h). Rollups are kept.
- **Operator CLI:** `scripts/analytics-prune.js` (over `openvibe-shared/analytics/pg`'s
  `pruneRawEventsPg`) runs a dry run by default and changes nothing; `--apply` deletes raw events older
  than `--days` (1..30, default 30). Run it where Network runs, with `DATABASE_URL` set.

## Shared Client Libraries

The `openvibe-shared` package ([OpenVibers/OpenVibe.Shared](https://github.com/OpenVibers/OpenVibe.Shared), pinned in package.json) provides drop-in vanilla JS components served at `/shared/` (and `/shared/v1/`). Only the package's browser files are served; a `?v=` equal to a file's content hash is cached for a year, anything else for five minutes:

| File | Purpose |
|------|---------|
| `navbar.js` | Universal top bar with service links, notification bell mount, user dropdown |
| `nav-icons.js` | Navbar glyphs, loaded by navbar.js |
| `notification-ui.js` | Toast popups, bell badge, notification panel with category tabs |
| `account-switcher.js` | Multi-account switcher panel with anonymous mode |
| `user-card.js` | Right-click context menu + user profile card with name effects |
| `notifications.js` | Shared constants (priorities, categories, types) — also used server-side |

Include them in any service page:
```html
<script src="https://openvibe.network/shared/navbar.js"></script>
<script src="https://openvibe.network/shared/notification-ui.js"></script>
<script src="https://openvibe.network/shared/account-switcher.js"></script>
<script src="https://openvibe.network/shared/user-card.js"></script>
```

**Boost (plan T11).** `/`, `/status` and `/updates` load `/shared/boost.js` (`data-main="#main"`): a same-site link between two pages with the same external scripts swaps only `<main id="main">` instead of loading the page. Today that is the `/updates?site=` filter links between `/updates` views; `/`, `/status` and `/updates` each load other scripts (the footer, the mark, the shipped log), so a move between them is a normal page load until their script sets match. Each carries `<meta name="ov-boost" content="network@<release>">`, the release id `/release.json` serves (`server/boost.js`), so a page from another deploy is a normal page load too. On `/` the static hero, intent picker and constellation stay outside `#main`, and the release id is part of the page cache key, so a deploy changes the `/` ETag. Pages without the marker (`/my`, `/login`, `/admin/*`, `/verify-email`, `/@:username`, the legal pages) are always a normal page load, by design. Page script that lives outside `#main` and wires something inside it re-wires on `ov:boost:load` (the shipped log on `/updates`, the shipped strip on `/`).

---

## Admin Panel

Accessible to users with `role = 'admin'`. All endpoints under `/api/admin/`.

| Endpoint | Description |
|----------|-------------|
| `GET /api/admin/email` | Email configuration status |
| `PUT /api/admin/email` | Update API key and email settings |
| `POST /api/admin/email/test` | Send test email |
| `GET /api/admin/settings` | All site settings (secrets masked) |
| `PUT /api/admin/settings` | Update site settings |
| `PUT /api/admin/users/:id/role` | Change user role |
| `PUT /api/admin/users/:id/ban` | Ban/unban user (sends notification) |
| `POST /api/admin/broadcast` | Send notification to all non-banned users |
| `GET /api/admin/health` | System health (counts, memory, uptime, email status) |
| `GET /api/admin/audit` | Audit log |

---

## Connected Services

| Service | Port | OAuth Client ID |
|---------|------|-----------------|
| OpenVibe.Live | 3000 | `live` |
| OpenVibe.Tools | 4001 | `tools` |
| OpenVibe.Games | 8000 | `games` |
| OpenVibe.Media | 4100 | `media` |

---

## Database Tables

| Table | Purpose |
|-------|---------|
| `users` | Accounts (username, email, password hash, role, bio, effects) |
| `oauth_clients` | Registered OAuth2 applications |
| `oauth_codes` | Authorization codes (5-min TTL) |
| `refresh_tokens` | Rotating refresh tokens (30-day) |
| `linked_accounts` | Connected external service accounts; `proof = 'code'` rows are profiles linked by a one-time code (`server/identity/code-links.js`), never a way in; those of an account merged into another are the surviving account's (the /my list, the card's `linked_services`, `/@name` and the `code_links` of `GET /api/v1/people/@name/page`) |
| `link_codes` | The one-time code waiting on a profile: one per person and place, a hash only, 30 minutes |
| `themes` | Theme catalog entries |
| `user_theme_prefs` | Per-user theme selections |
| `site_settings` | Key-value admin settings (email config, etc.) |
| `audit_log` | Admin action audit trail |
| `notifications` | All user notifications (UUID PK) |
| `notification_preferences` | Per-user category preferences |
| `anon_users` | Anonymous user identities |
| `user_sessions` | Active session tracking for multi-account |
| `name_holds` | Names dealt to a visit, held ten minutes (hashed visit and address; name-deal.js) |
| `name_deal_visits` | Deals a visit had, for one hour (the limit of 12) |
| `user_effects` | Equipped name/particle effects |
| `follows` | User follow relationships |
| `wallets` | OpenCoins balance per Network user |
| `coin_transactions` | OpenCoins ledger (deduped by app and idempotency key) |
| `dev_projects`, `dev_project_members` | Developer projects and member roles |
| `dev_apps`, `dev_credentials`, `dev_auth_codes` | Developer apps, hashed client secrets, app authorization codes |
| `dev_grants`, `dev_quotas` | App capability grants; per-project quotas (enforced by the owning service) |
| `dev_audit` | Append-only developer audit; rows that are platform events carry an event envelope |
| `dev_usage_windows`, `dev_usage_daily`, `dev_usage_errors` | Developer projects' usage from the services' hourly rollups (35 days), per day (400 days), sampled failures (30 days) |
| `analytics_events`, `analytics_hourly`, `analytics_daily` | Request analytics (raw ≤ 30 days) and rollups, within ADR-021; see [Analytics](#analytics-adr-021) |
| `user_modules`, `user_module_revisions`, `user_module_retirements` | User-module records, the last revision issued per (subject, namespace), retired namespace owners |
| `network_event_outbox` | Network's events on their way to OpenVibe.Events (developer projects, user modules, blocks) |
| `user_blocks` | Platform blocks by subject (blocker, blocked, active, per-pair revision) |
| `locker_keys` | The Locker key directory: a person's public keys, their fingerprint and their self-signature |
| `locker_key_backups` | The wrapped private keys, one row per person and kind (`passphrase`, `recovery`, `passkey`); opaque to Network |
| `locker_key_history` | Every Locker key change, append-only: the fingerprint before and after |
| `user_follows` | The follow graph by subject (follower, target type and id, active, notify flags, per-pair revision, source) |
| `today_event_states` | The latest version of each OpenVibe.Today stream the events consumer heard about (seq, status, title, time, visibility) |
| `push_uptake_daily` | Devices turned on for push per UTC day and source (the Follow offer, the bell, a settings page, unknown); no person |
| `analytics_visitor_days`, `analytics_day_salts` | The current day's salted visitor hashes and salt, deleted after the day's final rollup |
| `mesh_names` | The name a person proposes for one of their paired machines under a domain they proved (`<machine>.<domain>`), stored only and never published (plan 167; same switch) |
| `analytics_visitors_unknown` | Days of Network's own analytics rebuilt from the raw requests after their visitor hashes were deleted, so their visitors are shown as not known (a service and a date only) |
| `mesh_domains` | Domains a person proved with a TXT record at `_openvibe.<domain>`, for a private network on their own domain (plan 167; `NETWORK_MESH_DOMAINS`, off by default; nothing uses them yet; looked up again daily; the proof ends when the record has been gone for `NETWORK_MESH_DOMAIN_LAPSE_DAYS` days, 7 by default) |
| `network_routes`, `network_route_locations`, `network_route_health` | Routes: where OpenVibe's outgoing connections leave from, their ordered locations and the shared breaker from health reports (plan routes R2; `NETWORK_ROUTES`, off by default; [docs/routes.md](docs/routes.md)). A route credential is a `link_egress_sessions` row with its route, location, host and port |
| `network_route_events` | Routes' history for the admin page: each `network.route.changed` and `network.route.refused` event, written with the event (plan routes R5; same switch) |
| `email_failure_notices` | The UTC days a failing-mail notice went to the staff's bell, with the count of failures and addresses (no address); kept 30 days |

---

## Acceptance

`npm test` runs every test file in `test/` — `test/run.js` picks up each `*.test.js`, 297 files today
(temp databases, no network). They
cover OAuth with PKCE, OIDC discovery, refresh-token rotation and reuse, SSO and FedCM, subjects,
principals and grants, export and deletion, developer projects, export tokens and usage,
user modules, blocks, follows and their authority switch, analytics privacy, the registry and its
exposure, notifications and events, status and incidents, operator alerts, per-actor limits, and the
security suites (`security-session`, `security-redirects`, `security-secrets`, `security-private`,
`security-idor`, `security-ssrf`), plus the deploy wrapper.

## Security

Reporting a vulnerability: [SECURITY.md](SECURITY.md). The rules the code keeps:

- **Tokens.** Network signs every token with its RS256 key (`JWT_PRIVATE_KEY` or `data/keys`); refresh
  tokens are stored as SHA-256 and a reused one revokes its family; `token_valid_after` cutoffs are
  published so services refuse older tokens; client secrets are stored hashed and shown once.
- **Redirects.** Post-sign-in targets (`/login?return=`, `/sso/fanout?next=`) never run `javascript:`
  URLs or leave for a host OpenVibe does not own (`test/security-redirects.test.js`); OAuth redirects
  must be one of the client's registered URIs.
- **Private data.** Analytics keep no personal data beyond a day's salted hash; account export and
  deletion follow ADR-033; the internal routes take a capability-scoped service token only (the shared
  internal key was retired in plan T2).
- **CORS.** Only discovery and the registry are open to any origin; every other route uses the
  first-party allow-list.
- **Secrets.** Provider secrets come from the environment first, never printed; `SETUP_TOKEN`,
  `ADMIN_PASSWORD`, `NETWORK_EVENTS_SECRET`, the webhook secrets and `GITHUB_TOKEN` live in
  `/etc/openvibe/network.env` (0600), by name only.

## Sharing

The sharing system (design 2026-11-06) lets a person share an item on one site with another person.
The owning service stays the authority on access; Network keeps the index and the list.

### The events

Every share event arrives over OpenVibe.Events at `POST /internal/events` and is handled in
`server/sharing/events.js`. Network only projects the index; the owning service's share worker sends
the person's notification through Network's notification API, so silent grants and role edits make no
second notice here:

| Event | What Network does |
|-------|-------------------|
| `share.granted` | the item joins that person's list (a role/expiry edit updates it silently) |
| `share.revoked` | the item leaves that person's list |
| `share.transfer.requested` | the offer waits for the recipient |
| `share.transfer.accepted` | the recipient owns it now; remaining members move to the new owner and the old owner keeps viewer access only when kept |
| `share.transfer.declined` | nothing changed |
| `share.access.requested` | nothing is stored here; the owning service notifies the owner |

The payloads carry ids only (a `{ service, kind, id }` ref and a subject), never a title. The name of
an item and its own link come from the owning service's share API, `GET /api/v1/<kind>/<id>/share`,
asked on the person's behalf; when the service does not answer, the item is shown as its site and its
kind instead.

### The routes

| Route | What it answers |
|-------|-----------------|
| `GET /shared` | the page: every item shared with the signed-in person, on every site |
| `GET /api/v1/shared-with-me` | the same list as JSON, with the pending transfers and their Accept and Decline links |
| `GET /api/v1/share/suggestions` | the people this person has shared with (the share picker's suggestions): from their own history only, at most 20 |
| `GET /api/v1/share/name-check?name=` | one @name check for the share picker, thirty a minute for the person |

The event names and the payload shapes are Contracts share.v1, which is still being written; this code
waits for that release before it ships.

## Locker keys

The Locker (design 2026-11-06, `LOCKER-DESIGN-2026-11-06.md`) is end-to-end encryption for anything on
OpenVibe: a locked item is stored and served as ciphertext, and the keys never reach our servers. Network
is the key directory — it holds a person's **public** keys, their self-signature and a copy of the
**private** keys that the browser sealed, and it can never read a private key. The format and the library
are `openvibe-sdk/locker` and `openvibe-sdk/locker/server`; the browser seals the private keys, Network
only checks the shape of what it is given.

### What Network stores

| Table | What it holds |
|-------|---------------|
| `locker_keys` | the two P-256 public keys (the ECDH one receives content keys, the ECDSA one signs the fingerprint), the eight-word fingerprint and the self-signature |
| `locker_key_backups` | the wrapped private keys, one row per kind (`passphrase`, `recovery`, `passkey`), stored exactly as the browser sealed them |
| `locker_key_history` | every key change, append-only: the fingerprint before and the fingerprint after |

**What Network can read:** the public keys, the fingerprint, when the keys last changed, and the shape of
a backup (its size, its lock and its PBKDF2 count).

**What Network cannot read:** a private key, in any form. The private keys are wrapped by a key from the
person's locker passphrase (PBKDF2-SHA-256, 600 000 iterations or more) or by a passkey, and the wrapped
bytes are opaque here. If the passphrase and the recovery kit are both lost, nobody can open the locked
items, including OpenVibe — but the person can start again with a **reset** (see below).

### The proof: a change needs the key the person has now

A session cookie on its own must not be able to change a person's keys: a stolen session that swapped in
somebody else's keys would read everything locked for that person from then on. So a person who **already
has keys** proves they still hold them: the **current** signing key signs the change, and the signature
comes as `previous_signature` (base64, ECDSA P-256 over SHA-256). Without it the write is refused with
`403 locker.proof_required`.

The bytes to sign are these, as UTF-8 (`server/locker/proof.js`, exported so the browser signs the same
ones):

```
openvibe-locker key-change v1|<subject>|<new fingerprint>|<backups digest>
openvibe-locker forget v1|<subject>
```

- `<subject>` is the person's own `usr_…` id.
- `<new fingerprint>` is the eight words the **new** keys produce (`fingerprintOf`).
- `<backups digest>` is the lower-case hex SHA-256 of the **canonical JSON** of the backups that are
  written: the keys of every object sorted, no spaces, one backup per kind:

  ```json
  {"passphrase":{"envelope":"<base64>","format":"locker.envelope.v1"}}
  ```

The same proof covers a backups-only update (the fingerprint does not change).

### A reset, and forgetting

- **A reset** is for the person who lost both their passphrase and their recovery kit: `PUT /api/v1/me/keys`
  with `{"reset": true}` and no proof, allowed only when the session's sign-in is recent — the session
  token's `auth_time` within the last ten minutes (the OIDC claim Network's `signToken` puts on every
  session; the same rule the account deletion uses). Without it the write is refused with
  `403 locker.reauth_required`. A reset replaces the whole locker: new keys, and the backups that come with
  them; the old backups wrapped keys that are gone. It is written down as `reset`.
- **Forgetting** (`DELETE /api/v1/me/keys`, with `{"confirm": "forget my locker"}`) needs the same proof, over
  `openvibe-locker forget v1|<subject>`, or a recent sign-in.

### The routes

| Route | What it answers |
|-------|-----------------|
| `PUT /api/v1/me/keys` | my public keys, my self-signature and my wrapped backups |
| `GET /api/v1/me/keys/backup` | my own wrapped private keys, for a new device — never anybody else's |
| `DELETE /api/v1/me/keys` | forget my locker: the keys and the backups go, the history stays |
| `GET /api/v1/people/:subject/keys` | a person's public keys and fingerprint, by subject |
| `GET /api/v1/people/@:username/keys` | the same, by exact name |

The lookups need a signed-in person and are rate-limited to sixty a minute for each caller. Every answer
is `private, no-store`, and `Vary: Authorization, Cookie`.

```bash
# the public keys and the fingerprint of @maticus
curl -s -H "Authorization: Bearer $TOKEN" https://openvibe.network/api/v1/people/@maticus/keys
```

```json
{
  "subject": "usr_01JAB2C3D4E5F6G7H8J9K0MNPQ",
  "ecdh_public": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "signing_public": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "fingerprint": "alpha bravo charlie delta · echo foxtrot golf hotel",
  "updated_at": "2026-11-06T09:12:00.000Z",
  "changed_at": "2026-11-06T09:12:00.000Z"
}
```

`changed_at` is the last time the keys changed, so a share sheet can warn before it shares with a key the
people have not seen before. The fingerprint is computed here, never taken from the caller: a caller that
sends one that does not match its own keys is refused, and the self-signature must verify with the
signing key.

A backup is a Locker envelope with a password lock, base64, at most 16 KB, sealed with a PBKDF2 count
between 600 000 and 10 000 000. Network checks that with `openvibe-sdk/locker/server` and stores the bytes
as they came; it never opens one.

```json
{
  "ecdh_public": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "signing_public": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "self_signature": "…",
  "previous_signature": "…",
  "backups": {
    "passphrase": { "format": "locker.envelope.v1", "envelope": "…" }
  }
}
```

Every key change is announced on OpenVibe.Events as `locker.keys.changed`, with ids and fingerprints
only: no key, no signature, no blob ever leaves this service in an event, in a log line or in an answer.
The event's reason says why it happened: `created`, `rotated` (new keys), `restored` (the same keys, new
backups), `reset` or `forgotten`.

Every change also sends the person a Network notification, so a swap nobody asked for is seen:

| Change | What the person is told |
|--------|------------------------|
| `created` | "Your locker was set up: the things you lock are opened with these keys." |
| `rotated` | "Your locker keys changed: things locked for your old keys cannot be opened with the new ones." |
| `restored` | "Your locker backup was restored: the things you lock are opened with the same keys." |
| `reset` | "Your locker was reset: things locked for your old keys cannot be opened" |
| `forgotten` | "Your locker was forgotten: your keys and your backups are gone." |

## License

MIT (`license` in [package.json](package.json)).

<!-- versions:start -->
- openvibe-contracts: v0.527.0
- openvibe-sdk: v0.274.0
- openvibe-shared: v4.604.0
<!-- versions:end -->
