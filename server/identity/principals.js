'use strict';
/**
 * Service principals (roadmap Wave 1, ADR-003; contract identity.service-token-claims@1).
 *
 * A first-party service authenticates to /oauth/token with grant_type=client_credentials and the
 * OAuth client id/secret it already has, and receives a 5-minute RS256 token whose `cap` claim is
 * exactly what principal_grants allows it for the requested audience. Receivers check the one
 * capability each route performs (openvibe-contracts serviceAuth.requireCapability).
 *
 * Every internal route takes a service token and nothing
 * else. principal_usage counts, per caller and route, each decision.
 *
 * A run token (Codes C3): a client_credentials token that names the person it acts for (`on_behalf_of`, a usr_
 * subject) and may live up to two hours (`ttl`). Only a service that holds the consent grant for that audience
 * (ai.credential.manage — the grant that lets it store that person's own key in OpenVibe.AI) may mint one.
 */
const crypto = require('crypto');
const { serviceAuth, capabilities, assertValid, http } = require('openvibe-contracts');
require('./connections-capability');
const LINKED_PEOPLE = require('./linked-people');
const AI_ACTIVITY_CAPABILITY = require('../consent/ai-activity-capability');
const runTokens = require('./run-tokens');

const TOKEN_TTL_S = 300;
const SELF_AUDIENCE = 'openvibe.network';
// Contracts 0.349 adds this capability. Keep older pinned releases bootable while that PR is reviewed.
const EMAIL_READ_CAPABILITY = ['identity', 'emails', 'read'].join('.');
/** A run token (Codes C3) may live up to two hours: a coding attempt with a harness on the person's own machine. */
const MAX_RUN_TOKEN_TTL_S = 7200;
const MIN_RUN_TOKEN_TTL_S = 60;
const USER_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
/**
 * Acting for a person in Connect (Contracts 0.446.0, 11-18; plan §L.2 Finance Experts): a service Connect names (Actor,
 * Codes) calls Connect's MCP server as the person, through the per-app grants that person gave it on the Apps page. At
 * openvibe.network it is also the consent to mint a token naming that person, and such a token carries it alone.
 */
const CONNECT_ACT = 'network.connect.act';

const CHAT_NAMESPACES = ['chat.preferences', 'chat.tts_defaults', 'chat.dm_settings', 'chat.presence_prefs'];

// Initial grants: what each service does against Network today.
const DEFAULT_GRANTS = [
    // Agents register only their own person's records; Bot reports machine task answers and grant use.
    ['actor', 'network.agents.register', SELF_AUDIENCE, []],
    ['codes', 'network.agents.register', SELF_AUDIENCE, []],
    ['bot', 'network.agents.relay', SELF_AUDIENCE, []],
    ['network', 'bot.machine.relay', 'openvibe.bot', []],
    ['network', 'actor.a2a.task', 'openvibe.actor', []],
    // Mail relay checks one address at a time before forwarding; older Contracts pins omit this new capability.
    ...(capabilities.get(EMAIL_READ_CAPABILITY) ? [['mail', EMAIL_READ_CAPABILITY, SELF_AUDIENCE, []]] : []),
    ['mail', 'identity.trust.read', SELF_AUDIENCE, []],
    // Locker v1 stores private ciphertext in its own Media tenant. Network remains the key directory.
    ...['media.object.upload', 'media.object.read', 'media.object.delete'].map((cap) => ['locker', cap, 'openvibe.media', ['locker']]),
    ['locker', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['locker', 'network.notifications.push', SELF_AUDIENCE, ['locker']],
    ['locker', 'events.subscription.manage', 'openvibe.events', []],
    // The agent task bridge (agent plan section 19, 12-17): the dot works OpenVibe.Events' queue (service-token
    // mode; its OAuth mode is the scoped dot client above), and Network's own principal enqueues tasks for it.
    // Seeded once the pinned contracts know the capabilities (Contracts registers events.agents.*).
    ...(capabilities.get('events.agents.work') ? [['dot', 'events.agents.work', 'openvibe.events', []]] : []),
    ...(capabilities.get('events.agents.enqueue') ? [['network', 'events.agents.enqueue', 'openvibe.events', []]] : []),
    ['locker', 'events.event.publish', 'openvibe.events', []],
    ['locker', 'network.account.export.contribute', SELF_AUDIENCE, []],
    ['locker', 'network.account.deletion.confirm', SELF_AUDIENCE, []],
    ['live', 'network.coins.credit', SELF_AUDIENCE, ['live']],
    // OpenVibe.Quest pays a completed quest's OpenCoins (app_id quest, idempotency_key = the completion id), resolving
    // the person's subject to the wallet first, and subscribes to the events it counts (plan T19).
    ['quest', 'network.coins.credit', SELF_AUDIENCE, ['quest']],
    ['quest', 'network.levels.award', SELF_AUDIENCE, []],
    ['quest', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['quest', 'events.subscription.manage', 'openvibe.events', []],
    // Quest asks OpenVibe.Design to draft a missing badge glyph (design.glyph.draft; 11-28: the grant was never made, so
    // every ask failed at the token and Quest logged "Design draft request unavailable" 160 times in six hours).
    ['quest', 'design.glyph.draft', 'openvibe.design', []],
    // They subscribe to network.account.export_requested and network.account.deleted at boot (ADR-033).
    ...['actor', 'food', 'help', 'work', 'rent', 'media-hub', 'today'].map((svc) => [svc, 'events.subscription.manage', 'openvibe.events', []]),
    // Help sends ticket alerts and reads the staff directory for the queue and its reminder worker.
    ['help', 'network.notifications.push', SELF_AUDIENCE, ['help']],
    ['help', 'network.staff.read', SELF_AUDIENCE, []],
    ['help', 'ai.run.create', 'openvibe.ai', ['ai.complete']],
    // Their pages go into OpenVibe.Search: <svc>.index_document.* through each one's outbox (openvibe-publishing/search-feed,
    // contracts 0.128.0). Inventory publishes already (below).
    ...['work', 'rent', 'help', 'quest'].map((svc) => [svc, 'events.event.publish', 'openvibe.events', []]),
    // MediaHub publishes mediahub.video.published and mediahub.picture.uploaded (contracts 0.196.0; Events#91 gives a
    // hyphenated service its namespace without the hyphen).
    ['media-hub', 'events.event.publish', 'openvibe.events', []],
    // The same two subscriptions for the services that gained an account-event route on 2026-10-09 (SDK 0.37.0
    // startSubscriptions); deals, trade, tips and vip already hold the grant for their other subscriptions.
    ...['watch', 'services', 'wiki', 'blog', 'bot'].map((svc) => [svc, 'events.subscription.manage', 'openvibe.events', []]),
    // MediaHub resolves the usernames an owner names on a share link to subjects (only subjects are matched).
    ['media-hub', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // A membership's storage (Plus 100 GB, Pro 250 GB; the owner's 12-07 §10): the drive reads the person's membership.
    ['media-hub', 'billing.entitlement.check', 'openvibe.billing', []],
    // A member's own addresses (12-07 §10: Plus a short name and one more, Pro up to 10): Mail reads the membership.
    ['mail', 'billing.entitlement.check', 'openvibe.billing', []],
    // OpenVibe.Inventory (ADR-054) publishes inventory.* through its outbox and subscribes to the account events at boot;
    // Live is the issuer of the live.* kinds (its cosmetics), reads and equips for the people it serves.
    ['inventory', 'events.event.publish', 'openvibe.events', []],
    ['inventory', 'events.subscription.manage', 'openvibe.events', []],
    // Plan T16: Codes keeps the coding tasks people start on their own machines (run_tasks), so it answers account
    // export and deletion (ADR-033) and subscribes to them first; its account grants follow once it is subscribed.
    ['codes', 'events.subscription.manage', 'openvibe.events', []],
    // Billing, the money ledger since 2026-10-17, answers account export and deletion (Billing#77) and subscribes to them
    // at boot first; its account grants follow once it is subscribed.
    ['billing', 'events.subscription.manage', 'openvibe.events', []],
    // The Workshop (ADR-054 §6): a creator gives a badge to "@name"; Inventory resolves the name to a subject.
    ['inventory', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ...['inventory.item.read', 'inventory.item.list', 'inventory.equip.manage', 'inventory.item.grant', 'inventory.item.consume', 'inventory.definition.manage']
        .map((cap) => ['live', cap, 'openvibe.inventory', []]),
    // OpenVibe.Quest gives six of Live's items as quest rewards: Live names Quest a grantor of them (ADR-054 §3), so
    // Quest grants them itself (origin earned, the completion id as the key) and nothing else.
    ['quest', 'inventory.item.grant', 'openvibe.inventory', []],
    // OpenVibe.Games gives six of Live's items for achievements (Inventory's live-grantors.json names Games on them),
    // granted to signed-in players once each (origin earned, games:<game>:<achievement>:<subject> as the key).
    ['games', 'inventory.item.grant', 'openvibe.inventory', []],
    // OpenVibe.Play (contracts 0.172.0, Games ADR-0007 decision 10): Games registers Scraplandia and Salvage Rush as Play
    // titles and posts their scores and unlocks there. Play subscribes to the account events at boot (its account grants
    // are with the other services' above).
    ...['play.title.manage', 'play.result.write', 'play.player.read'].map((cap) => ['games', cap, 'openvibe.play', []]),
    ['play', 'events.subscription.manage', 'openvibe.events', []],
    ['live', 'network.coins.debit', SELF_AUDIENCE, ['live']],
    ['live', 'network.notifications.push', SELF_AUDIENCE, ['live']],
    // User modules: each service reads and writes the namespaces it owns (openvibe-contracts manifests/namespaces).
    // The chat.* namespaces are Chat's (chat.preferences since the Wave 6 cutover, chat.tts_defaults since
    // contracts 0.41.0). A service reading another's namespace sees only the fields `readers` lists for it.
    ['live', 'network.modules.read', SELF_AUDIENCE, ['live.profile', 'live.stats', 'live.loyalty', 'live.layout']],
    ['live', 'network.modules.write', SELF_AUDIENCE, ['live.profile', 'live.stats', 'live.loyalty', 'live.layout']],
    // Linked accounts (plan-restream-accounts-1220 B1): Live calls /api/v1/connections with its normal service token;
    // the person's live per-site connections.use:<platform> grant still decides every subject and platform.
    ['live', 'network.connections.use', SELF_AUDIENCE, []],
    ['chat', 'network.modules.read', SELF_AUDIENCE, CHAT_NAMESPACES],
    ['chat', 'network.modules.write', SELF_AUDIENCE, CHAT_NAMESPACES],
    // Presence (plan 2026-10-22 track X item 9): Chat draws the dot in its DMs and member lists. The API enforces
    // the rule for the person it is asked about (only people the seen person follows or is friends with);
    // Chat never sees a stranger's row.
    ['chat', 'network.presence.read', SELF_AUDIENCE, []],
    // Chat's chat-app bots (plan A4) resolve a Telegram/Discord/Slack account to its linked OpenVibe
    // subject, and register/confirm/unlink the one-time links. Only svc:chat may reach those routes;
    // the grant is what its service token is minted with.
    ['chat', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // One person, known everywhere (server/identity/linked-people.js): which person a linked Twitch, Kick or YouTube
    // account is, only where the person shows it and said so. By name, to Chat only.
    ...LINKED_PEOPLE.APPROVED_CALLERS.map((svc) => [svc, LINKED_PEOPLE.CAPABILITY.id, SELF_AUDIENCE, []]),
    ['ai', 'network.modules.read', SELF_AUDIENCE, ['ai.preferences', 'ai.usage_summary']],
    ['ai', 'network.modules.write', SELF_AUDIENCE, ['ai.usage_summary']],
    // The Exchange remake's uncensored tier: AI reads the account's 18+ confirmation before serving an uncensored
    // model (server/identity/adult.js, GET /internal/identity/adult).
    ['ai', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['community', 'network.modules.read', SELF_AUDIENCE, ['community.profile']],
    ['community', 'network.modules.write', SELF_AUDIENCE, ['community.profile']],
    ['wiki', 'network.modules.read', SELF_AUDIENCE, ['wiki.projects']],
    ['wiki', 'network.modules.write', SELF_AUDIENCE, ['wiki.projects']],
    ['tools', 'network.modules.read', SELF_AUDIENCE, ['tools.usage']],
    ['tools', 'network.modules.write', SELF_AUDIENCE, ['tools.usage']],
    ['games', 'network.modules.read', SELF_AUDIENCE, ['games.progress.summary']],
    ['games', 'network.modules.write', SELF_AUDIENCE, ['games.progress.summary']],
    // Wave 5: Community owns pastes. It resolves authors and uploads screenshot bytes to Media; Live writes
    // pastes into Community on behalf of its users and its AI jobs.
    ['community', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['community', 'media.object.upload', 'openvibe.media', ['community']],
    // VIS-6: Community asks Vision to sort an image paste before it can be public.
    ['community', 'vision.image.review', 'openvibe.vision', []],
    // The sharing pilot (2026-11-06, Community #261): a screenshot is a private Media object served only through
    // Community's checked proxy (read), the old unlisted copy is deleted after the move (delete), and share notices go
    // through Network's inbox (push). New defaults, never revoked: boot inserts them.
    ['community', 'media.object.read', 'openvibe.media', ['community']],
    ['community', 'media.object.delete', 'openvibe.media', ['community']],
    // Community records a reply as a chat (engaged) for the person who posted it, server-side (12-17, M11);
    // seeded once the pinned contracts know the capability (Contracts registers media.views.record).
    ...(capabilities.get('media.views.record') ? [['community', 'media.views.record', 'openvibe.media', ['community']]] : []),
    ['community', 'network.notifications.push', SELF_AUDIENCE, ['community']],
    // Tools tells a person what their scheduled tool answered (plan 2026-11-13 §AD.12 (g), Tools #378): one notification
    // per scheduled run, to the tool's owner by subject, as service 'tools' only.
    ['tools', 'network.notifications.push', SELF_AUDIENCE, ['tools']],
    // Wave 11: Tools job results as Media objects; Wave 12: Games map-editor assets.
    // tools.* : developer projects' results go to tools.app.<project_id>[.sandbox] (WS-L task 5).
    ['tools', 'media.object.upload', 'openvibe.media', ['tools', 'tools.*']],
    ['tools', 'media.object.read', 'openvibe.media', ['tools', 'tools.*']],
    ['games', 'media.object.upload', 'openvibe.media', ['games']],
    // Plan T12: Host keeps tenant deploy files in Media (Host#24, HOST_OBJECT_STORE=media), its own namespace only:
    // write-through on deploy, re-fetch on a cache miss, list and delete when its GC finds a blob unreferenced.
    // Plan T4 (Media cleanup): Live and OpenRestream reach Media with their own tokens instead of API keys. Live keeps
    // its objects under the live namespace (VOD/clip/thumbnail uploads, reads, lists, deletes); OpenRestream uploads the
    // recordings and thumbnails it produces there too.
    ...['media.object.read', 'media.object.list', 'media.object.upload', 'media.object.delete'].map(cap => ['live', cap, 'openvibe.media', ['live']]),
    // VIS-6: Live's auto-clip text guard reports a category-3 AI text to Vision.
    ['live', 'vision.image.review', 'openvibe.vision', []],
    // Live #1650 / Vision #377 (12-20): Live's unwired on-screen OCR reader (server/ai/viewers/ocr-ephemeral.js) asks
    // Network for a service token with audience openvibe.vision and explicit scope vision.text.read, and Vision's TLS
    // ephemeral OCR receiver checks svc:live plus this narrow capability. The grant is explicit-scope-only
    // and never delegated to an agent (developer/agents.js). A direct token requested without a scope
    // keeps minting only vision.image.review, never this private OCR capability. Vision #378 blocks svc:live on ordinary
    // POST /api/v1/ocr and MCP vision.read_text (403 / tool error before image load, OCR, AI, store or event) and
    // limits this grant to the non-retaining socket; Vision #378 must deploy BEFORE Network grants socket access.
    // It is distinct from vision.image.review: never substitute that grant or a wildcard, and the reader stays off
    // until both services deploy.
    ['live', 'vision.text.read', 'openvibe.vision', []],
    // media-hub: a record-only stream records into OpenVibe.Video's tenant as its owner's private video (plan 2026-10-22 §3 D1).
    ['openre', 'media.object.upload', 'openvibe.media', ['live', 'media-hub']],
    // Always on (2027-01-02): what Media says of a recording before and while it plays again, its signed address, and the list of
    // the recordings Live made of a stream. Live's tenant only; OpenRestream plays none that is not its owner's own and public.
    ['openre', 'media.object.read', 'openvibe.media', ['live']],
    // Compatibility register C-71: Inventory (Workshop badge images) and MediaHub (its library) reach Media with their
    // own tokens on their own tenants, not with app keys. Upload also covers the delete of an object.
    ['inventory', 'media.object.upload', 'openvibe.media', ['inventory']],
    // Codes keeps a person's task pictures in Media. Actor's sandbox skills keep scanned code resources there.
    // Each service reaches only its own tenant with its own token. A grant on Actor's tenant never reaches the agents
    // it hosts: an agent's token names only its project's namespaces (agent-tokens.test.js), so it gets no `actor`.
    ...['media.object.upload', 'media.object.read'].map((cap) => ['codes', cap, 'openvibe.media', ['codes']]),
    ...['media.object.upload', 'media.object.read'].map((cap) => ['actor', cap, 'openvibe.media', ['actor']]),
    ['media-hub', 'media.object.upload', 'openvibe.media', ['media-hub']],
    ['media-hub', 'media.object.read', 'openvibe.media', ['media-hub']],
    // Media's rotation detector (pictures, 2026-11-11): it asks OpenVibe.AI's `pics.orientation` workflow about a
    // 256 px copy of a picture whose EXIF did not settle the orientation (server/images/ai-orientation.js).
    ['media', 'ai.run.create', 'openvibe.ai', ['pics.orientation']],
    // Media's transcript translations endpoint reads stored translated captions through AI's narrow internal read
    // contract: the existing ai.run.read capability scoped to the media.captions namespace alone (never a wildcard
    // or another tenant). AI refuses the media.captions namespace on every ordinary reader (seller dashboard, run
    // readers) and accepts only Media's exact verified grant on the caption read route.
    ['media', 'ai.run.read', 'openvibe.ai', ['media.captions']],
    // OpenVibe.Video's AI edit (MediaHub server/video/ai-edit.js): media.analyze on finished uploads, local and unpaid;
    // OpenVibe.Pics alt text (server/pics/describe.js): pics.describe_image on new pictures;
    // caption translations (ai-edit drain): ai.translate, queued by viewers and drained boundedly.
    ['media-hub', 'ai.run.create', 'openvibe.ai', ['media.analyze', 'pics.describe_image', 'ai.translate']],
    // Plan L9 (2026-11-06): the screenshot pass. ovhost shots captures each public page at two viewports and
    // stores the PNG in OpenVibe.Media, in Host's own tenant (the "host" namespace): Host uploads, lists and
    // prunes its shots, and Blog reads them to put a before/after in the patch notes.
    ...['media.object.upload', 'media.object.read', 'media.object.list', 'media.object.delete'].map(cap => ['host', cap, 'openvibe.media', ['host']]),
    // Plan T3: Chat owns the six chat tables. Emote images go to Media under the chat namespace, and
    // the chat-AI summaries run in Chat with its own token.
    ['chat', 'media.object.upload', 'openvibe.media', ['chat']],
    ['chat', 'media.object.delete', 'openvibe.media', ['chat']],
    ['chat', 'ai.run.create', 'openvibe.ai', ['chat.*', 'ai.complete']],
    ['chat', 'ai.run.read', 'openvibe.ai', ['chat.*']],
    // Chat's room insight summarises only the messages of people who allowed AI use of them (plan L24,
    // purpose ai.train on kind chat): the job asks /internal/consent/check for the authors of its window.
    // Fail-closed: no answer leaves everyone out, as the consent contract says.
    ['chat', 'network.consent.read', SELF_AUDIENCE, []],
    // Activated when Contracts includes exchange.chat.export; only Chat imports a person's old chats.
    ...(capabilities.get('exchange.chat.export') ? [['chat', 'exchange.chat.export', 'openvibe.exchange', []]] : []),
    // Chat's AI members linked to a Food household read its pantry and plan (food.household.read; Contracts 0.189.0).
    ['chat', 'food.household.read', 'openvibe.food', []],
    // Vibe on openvibe.chat (Chat#139) searches the open web through Actor for the person it is talking with: Chat
    // names them in X-OV-Subject, so the task is theirs (their allowance and list, Chat recorded as `via`), and reads the
    // task it started for its answer (a delegated caller sees only the tasks it started).
    ['chat', 'actor.task.create', 'openvibe.actor', []],
    // Vibe's "remind me…" (plan L48): Chat sets a person's own reminder on Today, naming them with X-OV-Subject.
    ['chat', 'today.reminder.write', 'openvibe.today', []],
    // Vibe's "plan my day" (plan L48 V3, contracts 0.280.0): it reads the person's agenda for them, read-only, and
    // suggests; it sets nothing until they say yes.
    ['chat', 'today.agenda.read', 'openvibe.today', []],
    // Vibe's "start a 25-minute focus timer" (plan L48 R2): Chat sets that person's Dock timer in the Network,
    // naming them in the path, and writes the timer and nothing else (server/dock).
    ['chat', 'network.dock.timer.write', SELF_AUDIENCE, []],
    ['chat', 'actor.task.read', 'openvibe.actor', []],
    // Vibe sets up recurring work for the person it is talking with, in their own chat and after they agreed (Chat's
    // set_up_agent and my_agents tools): one of their OpenVibe Agents, made and listed as them (X-OV-Subject).
    ['chat', 'actor.agent.manage', 'openvibe.actor', []],
    // A server manager may attach one of their own Actor agents to a Chat channel. Chat runs that agent for its
    // owner when a channel member mentions it; Actor keeps the owner's allowance, approvals and daily run cap.
    ['chat', 'actor.agent.run', 'openvibe.actor', []],
    ['games', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // Games subscribes to network.user.token_valid_after (sign-out everywhere closes game sessions).
    ['games', 'events.subscription.manage', 'openvibe.events', []],
    // Media and Tools subscribe to network.user.token_valid_after too (their sign-in refuses older tokens).
    ['media', 'events.subscription.manage', 'openvibe.events', []],
    // VIS-6: Media asks Vision to review a visible image object before serving it.
    ['media', 'vision.image.review', 'openvibe.vision', []],
    ['tools', 'events.subscription.manage', 'openvibe.events', []],
    // Mod principals (ADR-013, WS-M task 3): Games registers its mod installs and changes their grants.
    ['games', 'mods.grant.manage', SELF_AUDIENCE, []],
    // Account export and deletion (ADR-033): the services that keep data about people push their export part and
    // confirm a deletion; the holders of each grant are the services Network waits for.
    // Since 2026-10-08 the services built from the skeleton answer too, through openvibe-sdk/account-data (SDK 0.36.0),
    // and since 2026-10-09 the older services that hold personal rows (SDK 0.37.0; each subscribed before this grant).
    // Codes since 2026-10-14 (its run_tasks, plan T16; subscribed first through Network#178). Play since 2026-10-14 (its
    // scores and unlocks; subscribed at its first boot, Network#189). Space again since 2026-10-16 (its spaces, Space#59;
    // subscribed first through Network#250). Billing since 2026-10-17 (the money ledger: balances and money records;
    // Billing#77, subscribed first through Network#263). Reviews since 2026-10-17 (members' reviews, Reviews#76; its
    // account-data consumer and subscriptions shipped first in Reviews#77). Host since 2026-10-19 (the console's sealed hosting
    // tokens and actions, benchmarks' submissions; Host#120, subscribed first through Network#284). AI since 2026-10-30 (its
    // conversations and runs; AI#206), Coupons since 2026-10-30 (its claims and coupons; Coupons#148), News since 2026-10-30
    // (its readers' lists; News#147), Run since 2026-10-30 (its jobs and runs; Run#115), Search since 2026-10-30 (its saved
    // searches and documents; Search#145), Sources since 2026-10-30 (its items and feeds; Sources#146) and Events since
    // 2026-10-30 (the bus itself keeps the events a person caused; Events#163). Each subscribed before this grant.
    // Zone since 2026-10-30 (the telemetry samples that name a person; Zone#87) and Tools since 2026-10-30 (the
    // tool jobs a person owns; Tools#TBD): the two services the sweep found still holding a person's rows without
    // a way to ask for them. Zone subscribes to the account topics at its next boot; Tools already subscribes
    // for the sign-out cutoffs.
    // Report since 2026-12-09 (a person's agent session reports, their default and share rows; Report#341, plan 7.10).
    // OpenRestream since 2027-01-01 (streams, destinations, connected accounts, chat places, own machines, live posts,
    // polls, kept chat lines and recordings' rows; OpenRestream#707). It subscribes at boot once OPENRE_EVENTS_SECRET
    // is set there (the grant is below with its other Events one); until then an export shows its part as missing
    // at the 30-minute deadline and a deletion lists it as outstanding.
    ...['ai', 'coupons', 'news', 'run', 'search', 'sources', 'events', 'zone', 'tools', 'report'].flatMap((svc) => [
        [svc, 'network.account.export.contribute', SELF_AUDIENCE, []],
        [svc, 'network.account.deletion.confirm', SELF_AUDIENCE, []],
    ]),
    ...['live', 'chat', 'community', 'media', 'games', 'actor', 'food', 'help', 'work', 'quest', 'rent', 'media-hub',
        'deals', 'trade', 'tips', 'vip', 'watch', 'services', 'wiki', 'blog', 'bot', 'inventory', 'codes', 'play', 'space', 'billing', 'reviews', 'host', 'domains', 'meme', 'vision', 'exchange', 'fun', 'cam', 'bench', 'casino', 'tours', 'shoes', 'connect', 'openre'].flatMap((svc) => [
        [svc, 'network.account.export.contribute', SELF_AUDIENCE, []],
        [svc, 'network.account.deletion.confirm', SELF_AUDIENCE, []],
    ]),
    // Wave 9: Tips starts purchases and transfers in Billing, follows settlement through Events, and
    // announces delivered tips in the creator's Live chat. Since plan T5 the announcement itself goes
    // through OpenVibe.Chat's typed ingress, with Tips' own service token (TIPS_CHAT_ADAPTER=chat;
    // OpenVibe.Tips server/delivery/chat.js asks for exactly these two capabilities).
    ['tips', 'billing.intent.create', 'openvibe.billing', []],
    ['tips', 'billing.transfer.create', 'openvibe.billing', []],
    ['tips', 'events.subscription.manage', 'openvibe.events', []],
    ['tips', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['tips', 'live.tips_delivery.write', 'openvibe.live', []],
    ['tips', 'chat.message.send', 'openvibe.chat', []],
    ['tips', 'chat.event.publish', 'openvibe.chat', []],
    ['live', 'tips.interaction.record', 'openvibe.tips', []],
    // Live reads a settled tip's shown view (public name, hidden amounts) for the channel's goal and tip history
    // (Live server/tips/tips-events.js; Tips posts its own chat lines to OpenVibe.Chat since the Billing cutover).
    ['live', 'tips.interaction.get', 'openvibe.tips', []],
    // Wave 7: Live manages its slots' streams, keys and sessions on OpenRestream; OpenRestream publishes
    // session/output events (Live consumes openre.session.* by webhook).
    // Since 2027-01-01 OpenRestream does Live's restreaming: Live ends the session of a stream that ended (else it ran on for
    // 15 s), and its Restream tab reads and changes the person's destinations there, in their name (X-OV-Subject).
    ...['openre.stream.read', 'openre.stream.write', 'openre.key.rotate', 'openre.session.read', 'openre.session.end', 'openre.output.read', 'openre.output.write']
        .map(c => ['live', c, 'openvibe.openre', []]),
    ['openre', 'events.event.publish', 'openvibe.events', []],
    // OpenRestream answers account export and deletion (its pair is with the other services' above): it subscribes to
    // network.account.export_requested and network.account.deleted at boot, through openvibe-sdk/account-data.
    ['openre', 'events.subscription.manage', 'openvibe.events', []],
    // OpenVibe Live on by default (contracts 0.126.0): OpenRestream asks Live for a slot on the person's channel bound to
    // their OpenRestream stream, so its sessions show on openvibe.live through Live's mirror.
    ['openre', 'live.openre.slot.bind', 'openvibe.live', []],
    // One chat with every outside platform (2027-01-01, contracts 0.524.0): a new OpenRestream worker asks Live to send the
    // one feed to it, so a deploy drops nobody's stream; OpenVibe.Chat reads the lines of a streamer's Twitch, Kick and
    // YouTube chats there and hands over the lines it cleared to go out.
    ['openre', 'live.openre.feed.write', 'openvibe.live', []],
    ...['openre.chat.read', 'openre.chat.write'].map(c => ['chat', c, 'openvibe.openre', []]),
    // Ban once (2027-01-01, a deliberate grant of its own): a ban, time-out or lift by a streamer or their channel moderator
    // in OpenVibe.Chat also counts on Twitch and Kick. Chat always names the streamer (X-OV-Subject), only for a streamer who
    // switched it on, never for staff acting alone; OpenRestream acts as the streamer's own connected account
    // (OPENRE_CHAT_MODERATION there, Chat server/chat/ban-once.js).
    ['chat', 'openre.chat.moderate', 'openvibe.openre', []],
    // Wave 16: Wiki publishes events, attaches Community discussion, cites Sources items, reads its Media.
    // Wiki (12-10): people's public names in a page's history (it stores only the subject; plan 10.2, UI note #238), and
    // its sharing notifications, whose token asked for both scopes and was refused ("not granted"), so no share,
    // access request or transfer ever notified anyone (server/sharing.js, server/identity/names.js).
    ['wiki', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['wiki', 'network.notifications.push', SELF_AUDIENCE, ['wiki']],
    ['wiki', 'events.event.publish', 'openvibe.events', []],
    ['wiki', 'community.comment.write', 'openvibe.community', []],
    ['wiki', 'community.comment.moderate', 'openvibe.community', []],
    ['wiki', 'sources.item.read', 'openvibe.sources', []],
    ['wiki', 'media.object.read', 'openvibe.media', ['wiki']],
    // "Vibe a wiki" (OpenVibe.Wiki server/wiki/vibe.js): research and writing through OpenVibe.AI, and the pictures a
    // generated page uses, stored in Media for the person who asked.
    ['wiki', 'ai.run.create', 'openvibe.ai', ['wiki.*', 'research.*', 'image.picture']],
    ['wiki', 'ai.run.read', 'openvibe.ai', ['wiki.*', 'research.*', 'image.picture']],
    ['wiki', 'media.object.upload', 'openvibe.media', ['wiki']],
    // Wave 16: Blog (same shape as Wiki; it may hide the thread of a post that stopped being public).
    ['blog', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // The network changelog reads the GitHub token the owner configures (server/integrations/github.js).
    ['blog', 'network.integration.github.read', SELF_AUDIENCE, []],
    ['blog', 'events.event.publish', 'openvibe.events', []],
    ['blog', 'community.comment.write', 'openvibe.community', []],
    ['blog', 'community.comment.moderate', 'openvibe.community', []],
    ['blog', 'media.object.read', 'openvibe.media', ['blog', 'host']],
    // Blog's covers (12-11, the owner: "use the screenshots and the AI image gen … to generate … a cover"): the art it makes
    // for a post is uploaded to its own namespace only.
    ['blog', 'media.object.upload', 'openvibe.media', ['blog']],
    // Wave 10: VIP sells plans through Billing and projects its entitlements from Billing events.
    ['vip', 'billing.intent.create', 'openvibe.billing', []],
    ['vip', 'billing.subscription.manage', 'openvibe.billing', []],
    ['vip', 'billing.entitlement.check', 'openvibe.billing', []],
    ['vip', 'billing.tier.manage', 'openvibe.billing', []],   // a creator's tier prices, kept by Billing (contracts 0.201.0)
    ['vip', 'events.event.publish', 'openvibe.events', []],
    ['vip', 'events.subscription.manage', 'openvibe.events', []],
    ['vip', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // Wave 17: Reviews reads Sources review items (and follows them by event), links Community discussion.
    ['reviews', 'sources.item.read', 'openvibe.sources', []],
    ['reviews', 'sources.source.read', 'openvibe.sources', []],
    ['reviews', 'events.event.publish', 'openvibe.events', []],
    ['reviews', 'events.subscription.manage', 'openvibe.events', []],
    ['reviews', 'community.comment.write', 'openvibe.community', []],
    // Wave 17: News reads Sources news items (and follows them and fetch failures by event).
    ['news', 'sources.item.read', 'openvibe.sources', []],
    ['news', 'sources.source.read', 'openvibe.sources', []],
    ['news', 'events.event.publish', 'openvibe.events', []],
    ['news', 'events.subscription.manage', 'openvibe.events', []],
    ['news', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['news', 'community.comment.write', 'openvibe.community', []],
    ['news', 'community.comment.moderate', 'openvibe.community', []],
    ['news', 'ai.run.create', 'openvibe.ai', ['news.*']],
    ['news', 'ai.run.read', 'openvibe.ai', ['news.*']],
    // Blog's "Draft with AI" (blog.draft_post; Blog server/domain/ai-drafts.js, 2026-09-24).
    ['blog', 'ai.run.create', 'openvibe.ai', ['blog.*', 'image.picture']],
    ['blog', 'ai.run.read', 'openvibe.ai', ['blog.*', 'image.picture']],
    // Blog's AI desks (server/desks.js): digests written from the items Sources has fetched.
    ['blog', 'sources.item.read', 'openvibe.sources', []],
    // Wave 19: Trade (informational) reads Sources filings and publishes events.
    ['trade', 'events.event.publish', 'openvibe.events', []],
    ['trade', 'sources.item.read', 'openvibe.sources', []],
    ['trade', 'sources.source.read', 'openvibe.sources', []],
    // Trade sends the companies its people follow to Sources' SEC watchlist (PUT /api/v1/sources/:key/watchlist,
    // contracts 0.518.0). Only that one route: Trade still holds no sources.source.manage, and no other client
    // holds this grant. A new row (never granted or revoked before, no namespaces): the boot seed inserts it, so no
    // RESTORED_GRANTS or CHANGED_DEFAULT_NAMESPACES entry.
    ['trade', 'sources.watchlist.write', 'openvibe.sources', []],
    // Trade's scripts/subscribe.js (Trade #9) manages its own Events subscriptions.
    ['trade', 'events.subscription.manage', 'openvibe.events', []],
    // Trade's AI briefs (trade.summarize_market_context over SEC's filed numbers; Trade server/domain/briefs.js, 2026-10-15).
    ['trade', 'ai.run.create', 'openvibe.ai', ['trade.*']],
    // Wave 18: Deals and Coupons; Wave 21 Stage B: the Host API publishes deploy/domain events.
    ['deals', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['deals', 'events.event.publish', 'openvibe.events', []],
    ['deals', 'events.subscription.manage', 'openvibe.events', []],
    ['deals', 'sources.item.read', 'openvibe.sources', []],
    ['deals', 'community.comment.write', 'openvibe.community', []],
    ['deals', 'community.comment.moderate', 'openvibe.community', []],
    // Coupons needs only the QA list and per-subject QA projection; the guard below confines this grant.
    ['coupons', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['coupons', 'events.event.publish', 'openvibe.events', []],
    // Coupons subscribes to the sources it watches (OpenVibe.Coupons scripts/subscribe.js), as Deals does.
    ['coupons', 'events.subscription.manage', 'openvibe.events', []],
    ['coupons', 'sources.item.read', 'openvibe.sources', []],
    // The ADR-033 sweep (2026-10-30): Run, Sources and Events subscribe to the two account topics themselves, through
    // openvibe-sdk/account-data (startSubscriptions creates the subscription on the bus), so they need the scope that
    // creates it. Events subscribes to its own bus: the account events it stores are the ones it has to answer for.
    ...['run', 'sources', 'events'].map((svc) => [svc, 'events.subscription.manage', 'openvibe.events', []]),
    ['host', 'events.event.publish', 'openvibe.events', []],
    // The console (Host#120, 2026-10-19) keeps people's sealed hosting tokens and their actions, and benchmarks (Host#117)
    // their submissions: Host subscribes to the two account events first (its export part and deletion grants follow).
    ['host', 'events.subscription.manage', 'openvibe.events', []],
    // T20 step 2 (2026-10-12, Space#36): the static hosting engine moved to Space, which publishes space.deploy.* and
    // space.domain.verified through its outbox. (Its forum-era grants stay revoked below.)
    ['space', 'events.event.publish', 'openvibe.events', []],
    // 12-11 (the owner: "leverage OpenVibe.Media … Backblaze and Cloudflare … for assets on Space … then we don't have
    // to have so much on the main server"): Space's object store writes every deploy file through to its own Media
    // namespace (SPACE_OBJECT_STORE=media; local disk becomes the read cache). Its token asked for these and got
    // invalid_scope.
    ...['media.object.upload', 'media.object.read', 'media.object.list', 'media.object.delete'].map((cap) => ['space', cap, 'openvibe.media', ['space']]),
    // T20 step 2, spaces: Space's AI builder (space.app.build, on behalf of the person building) and a space's own AI
    // (space.app.ask, on behalf of the visitor) on OpenVibe.AI (AI#108).
    ['space', 'ai.run.create', 'openvibe.ai', ['space.*']],
    ['space', 'ai.run.read', 'openvibe.ai', ['space.*']],
    // Account export and deletion again (Space#59): spaces hold personal data, so Space subscribes to the two account
    // events (its export part and deletion confirmation grants follow once its subscriptions answer).
    ['space', 'events.subscription.manage', 'openvibe.events', []],
    // Plan 2026-10-22 section Z, stage Z1: Space's builder becomes a task of the person's one agent. Space asks
    // OpenVibe.Actor for a task on the person's behalf (X-OV-Subject: the task is theirs, their allowance and their
    // list, Space recorded as the service that started it) and reads that task back to follow it.
    ['space', 'actor.task.create', 'openvibe.actor', []],
    ['space', 'actor.task.read', 'openvibe.actor', []],
    // The other way round: the agent works on the person's own spaces through Space's builder API (X-OV-Subject names
    // the person; Space reads and writes only that person's spaces, and publishing waits for the person's answer).
    ...['space.build.read', 'space.build.create', 'space.build.write', 'space.build.publish'].map((c) => ['actor', c, 'openvibe.space', []]),
    // The hosting catalog (plan T20 step 3) reads OpenVibe.Sources items in category hosting (Host#69).
    ['host', 'sources.item.read', 'openvibe.sources', []],
    // The Steam section of openvibe.games (the owner's valve.openvibe.games) reads OpenVibe.Sources items in category
    // games: Steam's featured lists (contracts 0.205.0).
    ['games', 'sources.item.read', 'openvibe.sources', []],
    // The hosting catalog's provider and plan discussion threads on OpenVibe.Community (Host#74).
    ['host', 'community.comment.write', 'openvibe.community', []],
    ['host', 'community.comment.moderate', 'openvibe.community', []],
    // ADR-030 (WS-E task 4): Live rebuilds its follows projection from Network's graph.
    ['live', 'network.follows.read', SELF_AUDIENCE, []],
    ['live', 'network.follows.write', SELF_AUDIENCE, []],
    // WS-E task 6: Live's creator dashboards read the full analytics built from its events.
    ['live', 'network.analytics.creator.read', SELF_AUDIENCE, []],
    // WS-H task 11: Host relays the alerts firing on the production host (ovhost alerts relay).
    ['host', 'network.operator.alert', SELF_AUDIENCE, []],
    // WS-X1: Host reports the platform's machines to the node registry (ovhost nodes report).
    ['host', 'network.link.report', SELF_AUDIENCE, []],
    ['host', 'network.resource.report', SELF_AUDIENCE, []],
    // D11 S3 (OWNER-SETTINGS.md): Network's admin proxy reads and changes every service's configuration as the owner,
    // on /internal/config. The nine internal <svc>.config.manage capabilities (Contracts 0.288.0) are held by Network
    // alone; the owner travels in X-OV-Subject, never in a grant. These are new rows, so the boot seed's ON CONFLICT
    // DO NOTHING inserts them; nothing was revoked and no namespaces moved, so no RESTORED_GRANTS or
    // CHANGED_DEFAULT_NAMESPACES entry is needed. The deploy applies them from ensureSchema() at boot.
    ...['ai', 'billing', 'services', 'watch', 'bench', 'report', 'host', 'codes', 'actor']
        .map((svc) => ['network', `${svc}.config.manage`, `openvibe.${svc}`, []]),
    // Network's own sign-in settings (network.signin, plan §AB.20) are answered in process: Contracts deliberately has
    // no network.config.manage (openvibe-contracts/test/run.js), and the proxy's callService dispatches `network`
    // locally. Nothing to seed.
    // The owner's Setup tab (OWNER-SETUP-AND-ADMIN-CLARITY-DESIGN, 2026-11-07): the same proxy reaches the eight more
    // services that hold an owner input. Their <svc>.config.manage capabilities are Contracts 0.308.0 (planned until
    // each service mounts /internal/config). A grant is seeded only once the pinned Contracts knows its capability, so
    // this works on the pin before 0.308.0 and seeds all eight at the first boot after the pin moves. New rows, as for
    // the nine: no RESTORED_GRANTS or CHANGED_DEFAULT_NAMESPACES entry.
    ...['chat', 'connect', 'deals', 'work', 'sources', 'design', 'domains', 'media', 'run', 'mail']
        .filter((svc) => capabilities.get(`${svc}.config.manage`))
        .map((svc) => ['network', `${svc}.config.manage`, `openvibe.${svc}`, []]),
    // The editorial queue's AI editor (Contracts 0.315.0, 2026-11-07): the orchestrator's service principal records
    // each service's decision on the AI-written text through that service's reviews route, as itself (a svc: principal,
    // no X-OV-Subject). Exactly the three capabilities, each for its own service's audience: never a wildcard, never
    // another service's. New rows, so no RESTORED_GRANTS or CHANGED_DEFAULT_NAMESPACES entry is needed.
    ['orchestrator', 'blog.review.ai_editor', 'openvibe.blog', []],
    ['orchestrator', 'news.review.ai_editor', 'openvibe.news', []],
    ['orchestrator', 'wiki.review.ai_editor', 'openvibe.wiki', []],
    // The owner's AI tab lists and edits AI's provider registry through AI's own admin API (GET/POST/PATCH
    // /api/v1/providers), as Network, naming the owner in X-OV-Subject.
    ['network', 'ai.provider.manage', 'openvibe.ai', []],
    // People's own controls (2026-11-11): Network calls OpenVibe.AI's ui.layout.suggest for the signed-in
    // person, naming them in X-OV-Subject, so the run counts against that person's own AI limits.
    ['network', 'ai.layout.suggest', 'openvibe.ai', []],
    // Host's demand planner reads AI's usage feed (Host #283): ai.usage.read on openvibe.ai.
    ['host', 'ai.usage.read', 'openvibe.ai', []],
    // Every AI call measured (ai-metrics.md, contracts 0.421.0): a product reports the model calls it made without
    // OpenVibe.AI (Actor's own provider calls, a person's local model through Bot, a Codes harness turn, Chat) to AI's
    // POST /api/v1/usage/calls, and AI prices and publishes each as ai.call.recorded@1.
    ...['actor', 'bot', 'codes', 'chat'].map((svc) => [svc, 'ai.usage.report', 'openvibe.ai', []]),
    // Plan T2 N4b: Bot pairs its users' machines with Network and reads or revokes only the principals it paired.
    ['bot', 'network.link.manage', SELF_AUDIENCE, []],
    // Plan T15: an owner adds an operator by @username on the robot's panel; Bot resolves it to the subject here.
    ['bot', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // Bot tells a person their turn on a robot has started (11-23, LOOI viewer turns): one notification as `service: bot`.
    ['bot', 'network.notifications.push', SELF_AUDIENCE, ['bot']],
    // A robot's line can let the owner's followers go first (11-23): Bot reads who follows the owner's channel.
    ['bot', 'network.follows.read', SELF_AUDIENCE, []],
    // ... and their subscribers (Billing's entitlement check for the person and the owner's channel).
    ['bot', 'billing.entitlement.check', 'openvibe.billing', []],
    // Plan T15: Bot runs each robot's OpenRestream stream for its owner (find/create/archive, key rotation), plays the live
    // session in the panel (session.read), restreams out (output.*) and sets the owner's streaming and recording
    // toggles on the stream, minting its own token with its Network client instead of a hand-set BOT_OPENRE_TOKEN.
    ...['openre.stream.read', 'openre.stream.write', 'openre.key.rotate', 'openre.session.read', 'openre.output.read', 'openre.output.write'].map(c => ['bot', c, 'openvibe.openre', []]),
    // Bot's outbox relays bot.robot.*, bot.estop.*, bot.command.* and its job metering posts run:<job>:<n> readings
    // (server/events/outbox.js, server/jobs/metering.js); both relays stayed off without these rows (2026-10-07).
    ['bot', 'events.event.publish', 'openvibe.events', []],
    ['bot', 'billing.usage.record', 'openvibe.billing', []],
    // Vibe by voice (contracts 0.214.0): a machine whose owner turned voice on sends voice_ask; Bot asks Vibe as that
    // owner through Chat (POST /internal/chat/vibe/ask), which keeps it in their "Voice on <machine>" chat.
    ['bot', 'chat.vibe.ask', 'openvibe.chat', []],
    // Each run is a chat you can open (consumer plan §4): Actor posts each passed run of a person's agent into their own
    // Vibe chat named after it (POST /internal/chat/vibe/deliver), while the agent's send_to_vibe is on.
    ['actor', 'chat.vibe.deliver', 'openvibe.chat', []],
    // Desks plan D4, "hand it to me": when an agent needs its person for a step on its desk (a sign-in, a code, a
    // CAPTCHA), Actor tells them wherever they are, with the link to take the desk over. Actor resolves the task's
    // owner (a usr_ subject) to Network's user id, then pushes as app 'actor'.
    // Codes tells the person when a task needs their approval, has a notice for them or used their spare usage
    // (server/domain/notify.js, approvals.js, notices.js, spare.js): it resolves the usr_ subject, then pushes as app
    // 'codes'. Never granted until 11-28, so every one was refused (invalid_scope, Codes' journal 11-21).
    ['codes', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // The Workbench's notes (staff only, 12-26): Codes asks who is staff now, because the Companion's token carries no role.
    ['codes', 'network.staff.read', SELF_AUDIENCE, []],
    ['codes', 'network.notifications.push', SELF_AUDIENCE, ['codes']],
    ['actor', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['actor', 'network.notifications.push', SELF_AUDIENCE, ['actor']],
    // Plan T18: OpenVibe.Watch relays watch.observation.recorded / watch.watch.triggered / watch.check.failed.
    ['watch', 'events.event.publish', 'openvibe.events', []],
    // Plan T18 step 4: a watch's notification action tells its owner when the condition fires. Watch resolves the owner
    // (a usr_ subject) to Network's user id, then pushes as app 'watch' (openvibe-sdk/notifications).
    ['watch', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['watch', 'network.notifications.push', SELF_AUDIENCE, ['watch']],
    // Plan T18 step 6: a watch's actor-task action gives Actor a task for the watch's owner. Watch names the owner in
    // X-OV-Subject, so the task is the person's (their allowance and list) and Actor records Watch as `via`.
    ['watch', 'actor.task.create', 'openvibe.actor', []],
    // A watch's actor-agent action runs the owner's personal agent (contracts 0.143.0, Actor's actor.agent.run).
    ['watch', 'actor.agent.run', 'openvibe.actor', []],
    // Project delegation (ADR-003 amendment 2026-10-12, contracts 0.153.0): a watch that names a project has its
    // run-job actions start Run jobs for the owner in that project (X-OV-Subject + X-OV-Project). Watch checks the
    // owner's membership when the watch is saved; Run checks it again before every delegated job.
    ['watch', 'run.job.submit', 'openvibe.run', []],
    // Code tools people make run as Run function jobs (openvibe-skill-runner@1.1.0; plan §AD.13 (2), Link v0.70.0): Tools
    // submits each run for the person it is for (X-OV-Subject, X-OV-Project) and reads the jobs it submitted.
    ['tools', 'run.job.submit', 'openvibe.run', []],
    ['tools', 'run.job.read', 'openvibe.run', []],
    // Actor runs a skill's sandbox tool and script_run (plan §AD.26 item 6, heavy scripts) as Run function jobs for the
    // person it works for (X-OV-Subject, X-OV-Project), reads them, and cancels one when its task is cancelled. Until
    // 11-18 Actor held none of these, so every skill tool it tried failed at the token endpoint.
    ...['run.job.submit', 'run.job.read', 'run.job.cancel'].map((c) => ['actor', c, 'openvibe.run', []]),
    ['watch', 'network.project.member.read', SELF_AUDIENCE, []],
    ['run', 'network.project.member.read', SELF_AUDIENCE, []],
    ['run', 'network.notifications.push', SELF_AUDIENCE, []],
    // Actor and Media read a person's project role before a project admin's control request (contracts 0.169.0).
    ['actor', 'network.project.member.read', SELF_AUDIENCE, []],
    // Actor's agents use the person's own apps in Connect (/mcp/all), only through the grants that person gave Actor
    // on the Apps page (a read grant in OpenVibe Finance: an Expert reads their money). The same for Codes.
    ['actor', CONNECT_ACT, SELF_AUDIENCE, []],
    ['codes', CONNECT_ACT, SELF_AUDIENCE, []],
    // One memory (plan §V.1, 11-23): what a person tells their agents to remember goes to OpenVibe.AI's store (the
    // Memory page), as suggestions the person keeps, and Actor recalls from it, always on behalf of that one person
    // (the `user` scope; AI's grantedScopes). Actor keeps only an agent's own working notes.
    ...['ai.memory.read', 'ai.memory.write'].map((c) => ['actor', c, 'openvibe.ai', []]),
    ['media', 'network.project.member.read', SELF_AUDIENCE, []],
    // Work's agent pillar: "Ask my Actor agent" on a tracked application gives Actor a task for that person (X-OV-Subject).
    ['work', 'actor.task.create', 'openvibe.actor', []],
    // Food's recipes pillar: food.suggest_recipes on OpenVibe.AI for the signed-in person (AI#57).
    ['food', 'ai.run.create', 'openvibe.ai', ['food.*']],
    ['food', 'ai.run.read', 'openvibe.ai', ['food.*']],
    // Rent's AI pillar: rent.screen_listing screens each posted listing for scam signs for Rent's staff (AI#87).
    ['rent', 'ai.run.create', 'openvibe.ai', ['rent.*']],
    ['rent', 'ai.run.read', 'openvibe.ai', ['rent.*']],
    // Sources is the one ingestion registry (plan F, contracts 0.210.0 categories): Food shows the FDA's food recall
    // reports (category food) and Rent HUD's Fair Market Rents (category housing) from it instead of fetching them.
    ['food', 'sources.item.read', 'openvibe.sources', []],
    ['rent', 'sources.item.read', 'openvibe.sources', []],
    // Work follows Arbeitnow through Sources (category jobs; plan F2, contracts 0.211.0 retire_after_sec retires closed jobs).
    ['work', 'sources.item.read', 'openvibe.sources', []],
    // Plan T13: OpenVibe.Services merges every authority's resource index (ADR-048 section 3): it reads each one's
    // GET /api/v1/resources under that authority's <id>.resource.read, with a token for that authority's audience.
    ['services', 'network.resource.read', SELF_AUDIENCE, []],
    // Phase 2 (contracts 0.129.0-0.134.0): watches, Actor tasks, robots, rooms, OpenRestream's streams and Community's
    // pastes and spaces.
    // Since contracts 0.150.0 the static hosting index is Space's (space.resource.read); Host's is retired.
    ...['media', 'events', 'space', 'watch', 'actor', 'bot', 'chat', 'openre', 'community'].map(id => ['services', `${id}.resource.read`, `openvibe.${id}`, []]),
    // ADR-048 control (plan T13 step 10): Services sends a person's control requests to the authority that owns the
    // resource. Watch is the first to take them (watch.resource.control, contracts 0.165.0; Watch#57).
    ['services', 'watch.resource.control', 'openvibe.watch', []],
    // Events is the second (events.resource.control, contracts 0.168.0): suspend and resume a person's subscription.
    ['services', 'events.resource.control', 'openvibe.events', []],
    // Actor and Media (contracts 0.169.0): stop a task; delete an object (the soft delete). Each acts for the resource's
    // own person or an admin of its project.
    ['services', 'actor.resource.control', 'openvibe.actor', []],
    ['services', 'media.resource.control', 'openvibe.media', []],
    // Space (contracts 0.170.0): delete a site, deploy or domain; Space decides by its own project roles.
    ['services', 'space.resource.control', 'openvibe.space', []],
    // OpenVibe.Zone (contracts 0.173.0, ADR-031 amendment): Services lists its zones and deletes one for a project admin.
    ['services', 'zone.resource.read', 'openvibe.zone', []],
    ['services', 'zone.resource.control', 'openvibe.zone', []],
    // OpenVibe.AI (contracts 0.499.0, plan item 212): Services lists the batches AI keeps (ai.batch, metadata only).
    ['services', 'ai.resource.read', 'openvibe.ai', []],
    // Person-owned resources (contracts 0.176.0, ADR-048 amendment 2026-10-15): Services acts on a person's own robot,
    // room, restream definition or paste for them; each authority checks the owner it holds.
    ['services', 'bot.resource.control', 'openvibe.bot', []],
    ['services', 'chat.resource.control', 'openvibe.chat', []],
    ['services', 'openre.resource.control', 'openvibe.openre', []],
    ['services', 'community.resource.control', 'openvibe.community', []],
    // Zone provisions each zone in Media and manages S3 access keys there for a project admin; it reads project roles here.
    ['zone', 'media.zone.provision', 'openvibe.media', []],
    ['zone', 'media.access_key.manage', 'openvibe.media', []],
    ['zone', 'network.project.member.read', SELF_AUDIENCE, []],
    // Zone sums Media's per-zone rollups (media.usage.recorded) in its usage view: its own Events subscription.
    ['zone', 'events.subscription.manage', 'openvibe.events', []],
    // Plan T14: OpenVibe.Run publishes run.job.* and hands each job to a paired Node through Bot's internal jobs API
    // (POST /api/v1/jobs, /jobs/:id/cancel, GET /jobs/:id, capability bot.job.dispatch, service-to-service only).
    ['run', 'events.event.publish', 'openvibe.events', []],
    ['run', 'bot.job.dispatch', 'openvibe.bot', []],
    // Plan T15: a channel bound to an OpenVibe.Bot robot lets its chat drive it. Live forwards !forward, !say … to Bot's
    // POST /api/v1/robots/:id/commands with X-OV-Subject naming the viewer, so Bot's roles, queue, cooldowns and e-stop
    // judge each one as that person (Live has no robot code of its own since Live's controls were deleted).
    ['live', 'bot.robot.control', 'openvibe.bot', []],
    // 12-12 (Maticus: "the robot or game per stream is important. as is i can't run two robots"): each stream slot can
    // show its own robot; Go live lists the streamer's own robots to pick from (Bot's GET /api/v1/robots?owner=, Live
    // asks only for the signed-in streamer's subject).
    ['live', 'bot.robot.read', 'openvibe.bot', []],
    // Plan T15/T17: a person's OpenVibe.Actor agent pilots their robot. Bot answers it only for the robot's owner
    // (X-OV-Subject) and only where that owner turned on "Let my OpenVibe.Actor agent drive this robot"
    // (robots.agent_control); its gate, limits and e-stop still judge every step.
    ['actor', 'bot.robot.read', 'openvibe.bot', []],
    ['actor', 'bot.robot.control', 'openvibe.bot', []],
    // Plan T14/T17 (contracts 0.166.0): the agent uses a person's own computer (OpenVibe.Link's computer plugin) through
    // Bot, only as that machine's owner (X-OV-Subject) and only where the owner turned on "Let my agent use this
    // computer"; the level the owner set on the machine decides what may happen there.
    ['actor', 'bot.computer.control', 'openvibe.bot', []],
    // A page Link drew for the Design bot (computer_page_check, plan §AD.25), judged by Vision's review panel: several
    // models on Design's rules, their agreement counted (Vision #225). Vision's own account pays, as for anyone.
    ['actor', 'vision.model.compare', 'openvibe.vision', []],
    // Plan L55 C1b (contracts 0.268.0): a chat turn shows the desk the agent works on, live, and lets the person take it
    // over. Actor asks Bot for a short-lived watch link to that desk (the private desk or its own desk-<name>, never the
    // owner's screen), only for the person's own machine and only where they let their agent use it.
    ['actor', 'bot.machine.watch_link', 'openvibe.bot', []],
    // Plan T17 (contracts 0.183.0): ask Actor from chat. Actor answers a person's "@actor …" in the room they asked in,
    // through Chat's service API (POST /internal/chat/messages), as "OpenVibe Actor".
    ['actor', 'chat.message.send', 'openvibe.chat', []],
    // Plan T18 step 7 (contracts 0.167.0): a watch's node source checks something on its owner's own network from their
    // machine. Bot lets Watch send only the read-only probe, as the owner, where they turned on "Let my watches check
    // things from this computer".
    ['watch', 'bot.computer.control', 'openvibe.bot', []],
    // Plan T14/T16 (contracts 0.161.0): a person's own machine runs jobs for them. Bot reports the worker offers of the
    // machines connected to it (each user-owned offer names its owner); Run reads them, owner included, to place a
    // person's job only on that person's own machines; Codes starts, follows and cancels a coding job for the signed-in
    // person in their project (X-OV-Subject + X-OV-Project), which Run checks before every job.
    ['bot', 'network.resource.report', SELF_AUDIENCE, []],
    ['run', 'network.registry.read', SELF_AUDIENCE, []],
    ...['run.job.submit', 'run.job.read', 'run.job.stream', 'run.job.cancel'].map((c) => ['codes', c, 'openvibe.run', []]),
    // Plan 2026-10-28 §6: Codes announces its coding tasks' state changes (codes.task.*, contracts 0.232.0).
    ['codes', 'events.event.publish', 'openvibe.events', []],
    // OpenVibe.Git (G1, 2026-11-09): Codes makes a repository for the person signed in, lists theirs and mints their
    // clone token, acting as that person with X-OV-Subject. The capability names are OpenVibe.Git's own, for the
    // openvibe.git audience only. They enter with the Contracts version that defines them (0.371.0): until the pin
    // moves, the grants are absent rather than unknown to the catalog.
    ...(capabilities.get('git.repo.read') && capabilities.get('git.repo.write') ? [
        ['codes', 'git.repo.read', 'openvibe.git', []],
        ['codes', 'git.repo.write', 'openvibe.git', []],
        // Plan §AD.10 step 1 (2026-11-15): a person's Actor makes repositories in their namespace, commits to them and
        // opens changes for them to merge, acting as that person with X-OV-Subject (Actor's git_* tools).
        ['actor', 'git.repo.read', 'openvibe.git', []],
        ['actor', 'git.repo.write', 'openvibe.git', []],
        // Plan §AD.10 step 2 (2026-11-15): a Space site published from a person's OpenVibe.Git repository. Space's
        // dashboard reads the person's repositories and sets where one is published (Git's space-publish), acting as
        // that person with X-OV-Subject; Space itself never fetches a repository.
        ['space', 'git.repo.read', 'openvibe.git', []],
        ['space', 'git.repo.write', 'openvibe.git', []],
    ] : []),
    // Plan §AD.10 step 2: OpenVibe.Git sends the folder of each push to the published branch to the owner's Space site
    // through Space's git deploy door, as that owner (X-OV-Subject); it lands as the site's preview.
    ['git', 'space.deploy.create', 'openvibe.space', []],
    ['git', 'identity.subject.resolve', SELF_AUDIENCE, []], // Resolve the stable subject for Git repository creation.
    // PowerChat (12-11): publishes its static previews to Space as itself (a maintainer of its projects there).
    ...['space.deploy.create', 'space.site.manage', 'space.site.config', 'space.domain.manage'].map((cap) => ['powerchat', cap, 'openvibe.space', []]),
    // Plan T16/T17 (contracts 0.162.0): a person's OpenVibe.Actor agent routes coding work to OpenVibe.Codes, which runs
    // it on that person's own machine (X-OV-Subject); Codes shows Actor only the tasks Actor started for that person.
    ...['codes.task.start', 'codes.task.read', 'codes.task.cancel'].map((c) => ['actor', c, 'openvibe.codes', []]),
    // Plan §AD.22 (2026-11-17): the other way round. A person's Codes conductor hands desktop and browser work to their
    // Actor (codes_actor_task), which runs it on their own machine or an OpenVibe shared node, acting as that person with
    // X-OV-Subject; Actor shows Codes only the tasks Codes started for them, and their own level still decides each step.
    ...['actor.task.create', 'actor.task.read'].map((c) => ['codes', c, 'openvibe.actor', []]),
    // Plan T18/T16: a watch's codes-run action starts a coding task for its owner on Codes (Watch#55).
    ['watch', 'codes.task.start', 'openvibe.codes', []],
    // Plan AD.37 (Contracts 0.450.0, 2026-11-21): a watch's usage source reads its owner's AI plan windows from Codes
    // (GET /api/v1/me/usage, X-OV-Subject): "detect your usage limit and … use that on Watch".
    ['watch', 'codes.task.read', 'openvibe.codes', []],
    // Plan T2 lane B step 3: Host places and runs per project, so it reads a project's tenancy, placement and quotas.
    // Other services get this row only when they ship a caller of GET /internal/projects/:project_id.
    ['host', 'network.project.read', SELF_AUDIENCE, []],
    // Plan G-P3: OpenVibe.AI is the service that spends for a developer project, so it reads the project's
    // tenancy and its own monthly ceiling (GET /internal/projects/:project_id/budget) and exchanges the
    // developer API keys a caller shows it (POST /internal/api-keys/exchange). Both are behind
    // NETWORK_DEV_API_KEYS; the capability is first-party and never grantable to apps.
    ['ai', 'network.project.read', SELF_AUDIENCE, []],
    // Community AI offers (Node's "Offer to the network", plan E4): AI reads the full internal resource list, including
    // each user-owned offer's owner, to place only opted-in requests on verified machines. Run and Bot hold the same read.
    ['ai', 'network.registry.read', SELF_AUDIENCE, []],
    // A community AI offer's "followers" audience: AI checks whether the requester follows the offer's owner (the
    // owner's channel) before placing a run. Read-only, like Live's.
    ['ai', 'network.follows.read', SELF_AUDIENCE, []],
    // Self-dealing: a community run whose requester is the offer owner  earns nothing.
    // AI resolves both subjects to the survivor before it records the seller's ledger.
    ['ai', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // WS-N task 12: ovhost incident / maintenance post to the status page.
    ['host', 'network.status.incident', SELF_AUDIENCE, []],
    // Plan §AD.21 item 6 (11-17): the release browser check runs on the shared node as a Run job, not as a full Chrome on
    // production after every deploy. ovhost browser-watch submits it for the operator, in their checks project
    // (X-OV-Subject + X-OV-Project, the ADR-003 delegation Run confirms with Network), and reads its report.
    ['host', 'run.job.submit', 'openvibe.run', []],
    ['host', 'run.job.read', 'openvibe.run', []],
    // Plan §AD.21b item 6: Live's live-lane speech-to-text (Parakeet, 10 s segments) as a Run job on the shared node,
    // not on production's four cores. Submit and read only, like Host's release check.
    ['live', 'run.job.submit', 'openvibe.run', []],
    ['live', 'run.job.read', 'openvibe.run', []],
    // AI's VOD and clip transcripts (Parakeet, 10 s pieces) as Run jobs on the shared node, local on any failure.
    ['ai', 'run.job.submit', 'openvibe.run', []],
    ['ai', 'run.job.read', 'openvibe.run', []],
    // WS-L task 4: OpenVibe.Host's scheduled Tools job proof (openvibe-toolsjob.timer, OpenVibe.Examples
    // scripts/tools-job-proof.js) submits a converter job as `probe` and finds its tools.job.* events.
    ['probe', 'tools.job.create', 'openvibe.tools', []],
    ['probe', 'tools.job.read', 'openvibe.tools', []],
    ['probe', 'events.event.read', 'openvibe.events', []],
    // The production mod lifecycle proof (WS-M task 6, Games apps/server/scripts/modLifecycleProof.ts): install, grant,
    // use and revoke a proof mod through Games' staff API.
    ['probe', 'games.mod.manage', 'openvibe.games', []],
    // Wave 20: the Codes portal relays its release events.
    ['services', 'events.event.publish', 'openvibe.events', []],
    ['ai', 'events.event.publish', 'openvibe.events', []],
    // AI on your own machines (contracts 0.219.0): a person's own model, on their own machine through its OpenVibe Link,
    // for that person's runs only (Bot checks the owner and their switch, "Let my AI use this computer's models").
    ['ai', 'bot.machine.ai', 'openvibe.bot', []],          // ai.run.* (AI server/events.js, 2026-09-24)
    // Run sessions (contracts 0.223.0, the Desks plan's D6): Run leases one desk per session on OpenVibe.Bot, acting for
    // the session's person; OpenVibe.Actor opens, uses and ends a browser session on Run for the person it works for.
    ['run', 'bot.desk.session', 'openvibe.bot', []],
    ...['run.session.create', 'run.session.read', 'run.session.control'].map((c) => ['actor', c, 'openvibe.run', []]),
    // Wave 13: Live's AI features run as OpenVibe.AI workflows (AI_SERVICE=remote in live.env).
    // Live runs its own live.* workflows, network.site_copy as the footer-copy fallback, and media.analyze
    // (local-first VOD/clip analysis, roadmap WS-O task 5) (OpenVibe.AI fails closed on a token with no ns).
    // 12-11: the Rundown's pictures run ai.image (server/rundown/pictures.js); without it every one was refused namespace_denied.
    ['live', 'ai.run.create', 'openvibe.ai', ['live.*', 'network.site_copy', 'media.analyze', 'ai.image']],
    ['live', 'ai.run.read', 'openvibe.ai', ['live.*', 'network.site_copy', 'media.analyze']],
    // A streamer's own provider key for their AI viewers lives in OpenVibe.AI (WS-O task 2): Live stores it there.
    ['live', 'ai.credential.manage', 'openvibe.ai', []],
    // A person's own provider key for the AI members they set up in Chat rooms (OpenVibe.Chat, a model of their own per
    // AI member: OpenAI, Anthropic or any OpenAI-compatible endpoint), stored in OpenVibe.AI with Chat as its owner.
    ['chat', 'ai.credential.manage', 'openvibe.ai', []],
    // Codes (Codes C3): it holds the consent of the people it builds for, so it stores their own provider key in
    // OpenVibe.AI (the grant above's twin for Codes), and their harnesses run through AI with a short-lived run token
    // that names them (ai.run.create for AI's own workflows: ai.messages for Claude Code, ai.complete for the
    // OpenAI-compatible harnesses). Nothing else of AI's.
    ['codes', 'ai.credential.manage', 'openvibe.ai', []],
    ['codes', 'ai.run.create', 'openvibe.ai', ['ai.messages', 'ai.complete']],
    // Actor (plan L55 C3): a person chooses the model their tasks run on, with their own provider key when they have
    // one (the key lives in OpenVibe.AI, never in Actor). Actor runs the call through AI's OpenAI-compatible endpoint
    // (workflow ai.complete), the same one Codes' harnesses use. 11-13 (plan §Z.9): and video.analyze, so an agent can
    // watch a video the person may read (AI checks the namespace; the person rides as on_behalf_of). Nothing else of AI's.
    ['actor', 'ai.run.create', 'openvibe.ai', ['ai.complete', 'video.analyze']],
    // Tools people make (plan 2026-11-13 §AD.7 step 2, Tools #364): a prompt tool runs through AI's ai.complete as the
    // person who runs it (on_behalf_of: their allowance, Vibes or keys pay, never the tool's maker). Nothing else of AI's.
    ['tools', 'ai.run.create', 'openvibe.ai', ['ai.complete']],
    // Agents run the tools people make (plan §AD.12 (b), Contracts 0.437.0 tools.made.run): Actor's and Codes' agents list
    // a person's tools and run one as them (X-OV-Subject), paid from that person's allowance; they never make or change one.
    ['actor', 'tools.made.run', 'openvibe.tools', []],
    ['codes', 'tools.made.run', 'openvibe.tools', []],
    // Codes' spare-usage planner reads a person's own machines for them, read-only (Contracts 0.455.0, Bot #537), so it
    // refreshes what each coding agent has left in the background, without the person's own token.
    ['codes', 'bot.machine.read', 'openvibe.bot', []],
    // And make one for the person who asked (Contracts 0.439.0 tools.made.write; the owner, 11-15: "use codes or actor
    // to create a tool for you completely end to end"): draft it from their words and save it as theirs, always private
    // until they publish it. Changing or deleting a tool stays the person's own. From the Contracts release that has it.
    ...(capabilities.get('tools.made.write') ? [
        ['actor', 'tools.made.write', 'openvibe.tools', []],
        ['codes', 'tools.made.write', 'openvibe.tools', []],
    ] : []),
    // A streamer's daily AI-viewer budget is an AI quota on their attribution (live:user:<id>), which Live sets.
    ['live', 'ai.quota.attribution.manage', 'openvibe.ai', []],
    // Wave 3: producers publish to OpenVibe.Events (their own source only, enforced by Events).
    ...['live', 'media', 'network', 'community', 'billing', 'chat', 'tools', 'games', 'search', 'sources', 'tips'].map(c => [c, 'events.event.publish', 'openvibe.events', []]),
    // Wave 14: Search subscribes to <owner>.index_document.* deliveries.
    ['search', 'events.subscription.manage', 'openvibe.events', []],
    // Plan T9: Search's saved-search notifier pushes one notification per new match through Network
    // (server/network-push.js). It resolves the saved search's owner (a usr_ subject) to Network's user id
    // first, then pushes as app 'search'.
    ['search', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['search', 'network.notifications.push', SELF_AUDIENCE, ['search']],
    // The Search Fabric (plan 2026-10-28 §4.5, Contracts 0.225.0 search.fabric.query): the web scope's ladder reads the
    // web through AI's MegaSource (research.gather: DeepSeek search for signed-in callers, Wikipedia for everyone), within
    // Search's own daily cap and AI's. Research and the embedder's ai.embed (hybrid ranking); no other AI workflow.
    ['search', 'ai.run.create', 'openvibe.ai', ['research.*', 'ai.embed']],
    ['search', 'ai.run.read', 'openvibe.ai', ['research.*']],
    // Actor's agents search through the fabric (SF-4): search_web asks the web scope as Actor, naming the task's person
    // in X-OV-Subject, so the paid steps count against that person's daily allowance.
    ['actor', 'search.query.delegate', 'openvibe.search', []],
    // AI researches on the fabric (sf4-research): the fabric's query and the delegated subject query, so its web scope
    // counts against the person's own Search allowance and never reaches a provider with an account identifier.
    ['ai', 'search.query.delegate', 'openvibe.search', []],
    ['ai', 'events.subscription.manage', 'openvibe.events', []],
    ['chat', 'search.query.delegate', 'openvibe.search', []],
    ['ai', 'search.fabric.query', 'openvibe.search', []],
    // AI's shared image task (image.picture, rich-content plan §4/§5) stores a found or made picture in the
    // calling product's Media tenant (blog, wiki) or AI's own, for the person the run acts for (X-OV-Subject).
    ['ai', 'media.object.upload', 'openvibe.media', ['ai', 'blog', 'wiki']],
    ['ai', 'media.object.read', 'openvibe.media', ['ai', 'blog', 'wiki']],
    // OpenVibe.Today (plan 2026-10-28 §5.3): today.event.* from its outbox, reminders as notifications to the person
    // who set them (resolved from their usr_ subject), and its live.stream.* and account subscriptions.
    ['today', 'events.event.publish', 'openvibe.events', []],
    ['today', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['today', 'network.notifications.push', SELF_AUDIENCE, ['today']],
    // Support inboxes (Chat's server/inbox/, 2026-10-24): a visitor who asks for a person, or writes while waiting,
    // notifies the inbox's people through Network as service 'chat' (the push route checks that by the token's own
    // name; no namespace, so Chat's module namespaces stay the chat.* ones). Chat already resolves subjects.
    ['chat', 'network.notifications.push', SELF_AUDIENCE, []],
    ['live', 'events.subscription.manage', 'openvibe.events', []],
    ['live', 'events.event.read', 'openvibe.events', []],
    // VIP gates in products: Chat's subscriber badge, Community's and Blog's members-only content, Live's own checks.
    ['chat', 'vip.entitlement.check', 'openvibe.vip', []],
    ['community', 'vip.resource.policy.evaluate', 'openvibe.vip', []],
    ['blog', 'vip.resource.policy.evaluate', 'openvibe.vip', []],
    // WS-K task 8: Wiki's VIP spaces and pages (Wiki server/integrations/vip.js).
    ['wiki', 'vip.resource.policy.evaluate', 'openvibe.vip', []],
    ['live', 'vip.entitlement.check', 'openvibe.vip', []],
    // Tips' members-only posts (Tips #194): the post text only for a member of the post's tier.
    ['tips', 'vip.entitlement.check', 'openvibe.vip', []],
    ['community', 'events.subscription.manage', 'openvibe.events', []],
    ['community', 'events.event.read', 'openvibe.events', []],
    ['community', 'events.event.publish', 'openvibe.events', []],   // community.* events (Community server/events.js, 2026-09-24)
    ['billing', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // D12: a person's Balance lists the projects they administer and checks the role before a transfer. Billing acts
    // for the signed-in person with its own service token, never with theirs.
    ['billing', 'network.project.member.read', SELF_AUDIENCE, []],
    // D12 Vibes Pay: the pay sheet names the app's project (its name and icon) from GET /internal/projects/:id.
    ['billing', 'network.project.read', SELF_AUDIENCE, []],
    ['chat', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['live', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // Live's avatar picker reports to Network, and Live reads the URL registry and
    // the OpenCoins totals with capabilities of their own (the registry read used identity.subject.resolve, the coin
    // totals network.coins.credit).
    ['live', 'network.avatar.write', SELF_AUDIENCE, []],
    ['live', 'network.registry.read', SELF_AUDIENCE, []],
    ['live', 'network.coins.read', SELF_AUDIENCE, []],
    // Media records each object's owner as a canonical subject (roadmap D01/D20): it resolves the app-local
    // owner ids it is given (X-OV-User-Id) through resolve-batch, in its backfill and its reconcile job.
    ['media', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['live', 'community.paste.create', 'openvibe.community', []],
    ['live', 'community.paste.write', 'openvibe.community', []],
    ['live', 'community.paste.moderate', 'openvibe.community', []],
    // One canonical channel/owner resolver (roadmap §10.5/§15.10, D20-R1): OpenRestream, Media and Community (Pulse)
    // resolve channels, streams, VODs and clips through Live's /internal/lineage/resolve instead of their own
    // channel mappings.
    ...['openre', 'media', 'community'].map(c => [c, 'live.lineage.resolve', 'openvibe.live', []]),
    // MediaHub's chapter/IndexNow sweep needs Live's bounded Rundown status, not any
    // episode content. Only the existing MediaHub service client may ask for this read.
    ['media-hub', 'live.episodes.status.read', 'openvibe.live', []],
    // Wave 5 remainder: Live comments on its own entities, publishes stream/VOD items to Pulse, and
    // hides a thread when it takes the entity down.
    ['live', 'community.comment.write', 'openvibe.community', []],
    ['live', 'community.comment.moderate', 'openvibe.community', []],
    // Video uploads belong to MediaHub; it checks item visibility and owner rights before handing
    // the Community thread to a viewer or moderating a comment on that item.
    ['media-hub', 'community.comment.write', 'openvibe.community', []],
    ['media-hub', 'community.comment.moderate', 'openvibe.community', []],
    ['live', 'community.pulse.write', 'openvibe.community', []],
    // Wave 6: OpenVibe.Chat reads Live's chat context and asks Live for effects; Live bridges its remaining
    // chat writers to Chat and reads presence. (The read mirror back to Live was retired 2026-10-05: see REVOKED_GRANTS.)
    ['chat', 'live.chat_context.read', 'openvibe.live', []],
    ['chat', 'live.chat_effects.write', 'openvibe.live', []],
    // Chat consumes live.release.deployed (the deploy card, register C-84) and network.module.updated
    // (its chat.preferences cache) through its own Events subscriptions, created at Chat's boot.
    ['chat', 'events.subscription.manage', 'openvibe.events', []],
    // Platform blocks (WS-E task 5): Chat (DMs, mentions) and Community (replies) read who blocked whom;
    // both also follow network.block.changed through their own Events subscriptions.
    ['chat', 'network.blocks.read', SELF_AUDIENCE, []],
    ['community', 'network.blocks.read', SELF_AUDIENCE, []],
    // "Use my public posts for AI training" (Contracts 0.494.0, POST /internal/ai-training/check): the sites that show
    // people's public pages ask what the switch says and send the no-training signals. Read only, and it only narrows:
    // the answer never opens anything. New rows, no namespaces: no RESTORED_GRANTS or CHANGED_DEFAULT_NAMESPACES entry.
    ['blog', 'network.ai_training.read', SELF_AUDIENCE, []],
    ['chat', 'network.ai_training.read', SELF_AUDIENCE, []],
    ['community', 'network.ai_training.read', SELF_AUDIENCE, []],
    ['live', 'network.ai_training.read', SELF_AUDIENCE, []],
    ['media', 'network.ai_training.read', SELF_AUDIENCE, []],
    ['media-hub', 'network.ai_training.read', SELF_AUDIENCE, []],   // OpenVibe.Pics and OpenVibe.Video
    // Friends across every site (plan §AB.51, Contracts 0.431.0): Chat reads a person's mutual friends from
    // Network's GET /internal/friends (network.friends.read) to offer them in its contacts and to start a DM.
    // The row is new (never granted and never revoked before), so it needs no RESTORED_GRANTS entry, and it
    // carries no namespaces, so no CHANGED_DEFAULT_NAMESPACES entry either.
    ['chat', 'network.friends.read', SELF_AUDIENCE, []],
    // Setup done by your agent (plan §AB.44, Contracts 0.432.0): Actor's setup skill saves the key(s) of the one Setup row
    // a live, owner-made grant names (POST /internal/setup/grants/:id/save). A new row: no RESTORED_GRANTS entry.
    ['actor', 'network.setup.grant.save', SELF_AUDIENCE, []],
    ['live', 'chat.live_bridge.write', 'openvibe.chat', []],
    ['live', 'chat.presence.read', 'openvibe.chat', []],
    // Plan T3: Live reads a channel's moderation settings, its moderators and emote count from Chat.
    ['live', 'chat.moderation.read', 'openvibe.chat', []],
    ['live', 'chat.message.send', 'openvibe.chat', []],
    // Plan T3 J2/J4b: Live writes through Chat's typed internal ingress (events, moderation, cache hints)
    // and reads them through Chat's internal read API, in place of its mirrored copy (Chat docs/chat-ingress.md).
    ['live', 'chat.event.publish', 'openvibe.chat', []],
    ['live', 'chat.moderation.write', 'openvibe.chat', []],
    ['live', 'chat.cache.invalidate', 'openvibe.chat', []],
    ['live', 'chat.stats.read', 'openvibe.chat', []],
    ['live', 'chat.messages.read', 'openvibe.chat', []],
    ['live', 'chat.analysis.read', 'openvibe.chat', []],
    ['live', 'chat.moderation.queue.read', 'openvibe.chat', []],
    ['live', 'chat.sounds.read', 'openvibe.chat', []],
    ['live', 'chat.sounds.write', 'openvibe.chat', []],
    // Live as a Billing client (Billing is the money ledger since 2026-10-17). Never cashout.manage or ledger.admin:
    // approving payouts is a separately controlled capability (ADR-012 rule 10). stats.read: the home's network-wide
    // Vibes bought and subscriptions, which name nobody (contracts 0.203.0).
    ...['billing.intent.create', 'billing.transfer.create', 'billing.balance.read', 'billing.cashout.request',
        'billing.subscription.manage', 'billing.entitlement.check', 'billing.stats.read'].map(c => ['live', c, 'openvibe.billing', []]),
    // Tools platform S9: products call the Tools run API (the kiosk's page titles, Chat's audio conversion,
    // Community's save-as-paste) with their own token, on the service tier instead of the anonymous one.
    ...['live', 'chat', 'community'].flatMap(c => ['tools.tool.run', 'tools.job.read'].map(cap => [c, cap, 'openvibe.tools', []])),
    // Tools indexes its own tool pages in Search through the owner API (owner tools only).
    ['tools', 'search.document.write', 'openvibe.search', []],
    // OpenVibe.Video's public uploads in Search through the owner API (owner media-hub; Events cannot carry a hyphen).
    ['media-hub', 'search.document.write', 'openvibe.search', []],
    // OpenVibe.Food's checked library recipes in Search through the owner API (owner food).
    ['food', 'search.document.write', 'openvibe.search', []],
    // OpenVibe.Bot's robot model pages in Search through the owner API (owner bot).
    ['bot', 'search.document.write', 'openvibe.search', []],
    // OpenVibe.Space's live websites in Search through the owner API (owner space, type site; plan §AD.10 step 6).
    ['space', 'search.document.write', 'openvibe.search', []],
    // Plan T5 step 7: Tools posts one usage reading per ended tool job to Billing (POST /api/v1/usage).
    ['tools', 'billing.usage.record', 'openvibe.billing', []],
    // Plan T5 step 14: Network's own usage producers — AI (per model run), Events (per delivered event)
    // and Media (per stored object) post their platform.usage-sample@1 readings to Billing
    // (POST /api/v1/usage) with their own token. Recording usage only: none of them holds a money
    // capability (billing.ledger.admin / billing.cashout.manage).
    ['ai', 'billing.usage.record', 'openvibe.billing', []],
    ['events', 'billing.usage.record', 'openvibe.billing', []],
    ['media', 'billing.usage.record', 'openvibe.billing', []],
    // The same for Space (gb-month of a Network project's deploy bytes, Space#43) and Watch (one reading per completed
    // check, Watch#54). Recording usage only.
    ['space', 'billing.usage.record', 'openvibe.billing', []],
    ['watch', 'billing.usage.record', 'openvibe.billing', []],
    // Project secrets (ADR-056): Actor signs a task's webhook deliveries with the project secret its secret_ref names,
    // when the project granted that secret to actor for sign. The capability is the door; each secret's grant decides.
    ['actor', 'network.secret.use', SELF_AUDIENCE, []],
    // Watch reveals a source credential to its source's origin, and signs a webhook action, with a project secret its
    // watch names (Contracts 0.179.0); each secret's project grant decides.
    ['watch', 'network.secret.use', SELF_AUDIENCE, []],
    // AI reveals a project's own provider key to that provider's origin for one run of an app that names it on
    // /v1/chat/completions (x_openvibe.provider, AI#74); each secret's project grant decides.
    ['ai', 'network.secret.use', SELF_AUDIENCE, []],
    // Domains reveals a person's provider token (their own project's secret, granted to domains for that provider's
    // origin) for one call to the provider's API (plan 2026-10-28 §5.1, DOM-2).
    ['domains', 'network.secret.use', SELF_AUDIENCE, []],
    ['domains', 'events.subscription.manage', 'openvibe.events', []],
    // OpenVibe.Meme (contracts 0.234.0): its public entries in Search through the owner API (owner meme), and its
    // account-event subscriptions at boot; its export and deletion grants are with the other services' above.
    // It also runs OpenVibe.AI's generate operation (the judge that scores a candidate from its own citations and
    // writes the entry, and the writing pass for the encyclopedia), the same way Design and Bench do.
    ['meme', 'search.document.write', 'openvibe.search', []],
    ['meme', 'events.subscription.manage', 'openvibe.events', []],
    ['meme', 'ai.run.create', 'openvibe.ai', ['ai.generate']],
    // Vision's ordinary model calls keep ai.complete. Private local CLIP has its own narrow scope, not ai.embed or ai.*.
    ['vision', 'ai.run.create', 'openvibe.ai', ['ai.complete', 'ai.embed.clip']],
    // Mail's opt-in Inbox AI runs only ai.complete through OpenVibe.AI, attributed to the mailbox owner.
    ['mail', 'ai.run.create', 'openvibe.ai', ['ai.complete']],
    ['mail', 'ai.run.read', 'openvibe.ai', ['ai.complete']],
    ['vision', 'events.subscription.manage', 'openvibe.events', []],
    // VIS-6: the operator review, its evidence view and the decision that releases Media's evidence hold.
    // The media namespaces are the first-party tenants whose objects can be reviewed.
    ['vision', 'media.object.review.view', 'openvibe.media', ['live', 'community', 'media']],
    ['vision', 'media.object.review.decide', 'openvibe.media', ['live', 'community', 'media']],
    ['vision', 'vision.review.read', 'openvibe.vision', []],
    ['vision', 'vision.review.decide', 'openvibe.vision', []],
    // Vision publishes vision.result.ready and vision.alert (VIS-5, contracts manifests/services/vision.json): without this
    // its outbox retried every event (found 11-02 with Events' sources check).
    ['vision', 'events.event.publish', 'openvibe.events', []],
    // F1: Vision asks the consent check and sends a consent request to a named person who has an account.
    ['vision', 'network.notifications.push', SELF_AUDIENCE, ['vision']],
    // OpenVibe.Exchange (contracts 0.235.0): its public listings in Search through the owner API (owner exchange), and
    // its account-event subscriptions; its export/deletion pair is above. v1 writes no grant and runs no sandbox code.
    // The 2026-11-06 remake makes Exchange the network's AI front: chat and Try it run ai.complete on a person's
    // behalf (on_behalf_of), and the catalog/usage reads are public.
    ['exchange', 'search.document.write', 'openvibe.search', []],
    ['exchange', 'events.subscription.manage', 'openvibe.events', []],
    // Exchange's /code page and its public code API read the GitHub repositories OpenVibe.Sources keeps
    // (Sources 2026-11-12, the `github` source in category code).
    ['exchange', 'sources.item.read', 'openvibe.sources', []],
    ['exchange', 'ai.run.create', 'openvibe.ai', ['ai.complete']],
    // OpenVibe.Exchange's owner-only /console calls AI's admin JSON API. Exchange checks the signed-in Network
    // owner's role before every console route; the service token keeps only the read and operator-write caps needed
    // by the console, scoped to its existing AI audience.
    ...['ai.usage.read', 'ai.workflow.manage', 'ai.provider.manage'].map((cap) => ['exchange', cap, 'openvibe.ai', []]),
    // The Exchange's Arena (11-06): a blind pair is a Bench round Exchange creates, each person's vote is a judgement it
    // casts for them (X-OV-Subject), and /rankings reads the chat.arena boards.
    ['exchange', 'bench.round.create', 'openvibe.bench', []],
    ['exchange', 'bench.judgement.cast', 'openvibe.bench', []],
    ['exchange', 'bench.board.read', 'openvibe.bench', []],
    // Codes publishes a finished benchmark task's scores to Bench (Compare's /api/v1/runs) as a verified run
    // (Codes server/domain/bench-publisher.js asks for audience openvibe.bench, scope bench.run.publish; plan 7.10).
    ['codes', 'bench.run.publish', 'openvibe.bench', []],
    // The evaluation loop (compare-arena-ecosystem.md, Contracts 0.422.0): Codes records its races (tests, then the merge)
    // and Run records the Arena's race plays as bench.match@1 at Bench's POST /api/v1/matches.
    ...['codes', 'run'].map((svc) => [svc, 'bench.judgement.cast', 'openvibe.bench', []]),
    // OpenVibe.Fun (contracts 0.236.0): its public quests and plans in Search through the owner API (owner fun), and
    // its account-event subscriptions; its export/deletion pair is above. Live and Chat are public reads and Today
    // uses the viewer's own token, so it holds no Live, Chat or Today grant. The optional OpenCoin grants
    // (identity.subject.resolve, network.coins.credit) are not seeded while FUN_COINS is off.
    ['fun', 'search.document.write', 'openvibe.search', []],
    ['fun', 'events.subscription.manage', 'openvibe.events', []],
    // OpenVibe.Cam (contracts 0.237.0): it resolves the @username a camera grant names to a canonical subject
    // (a subject id works without it), and it subscribes to the two account Events topics at boot; its
    // export/deletion pair is with the other services' above. Media's live frame and Live's stream read are public
    // GETs, Pics takes the viewer's own token, and Live's cam button calls POST /api/v1/stills with the viewer's own
    // token, so it holds no Media, Live or Pics grant. v1 makes nothing public, so no Search grant.
    ['cam', 'identity.subject.resolve', SELF_AUDIENCE, []],
    ['cam', 'events.subscription.manage', 'openvibe.events', []],
    // F1: Cam pushes one notification per familiar-face event (name, unknown person, package, door).
    ['cam', 'network.notifications.push', SELF_AUDIENCE, ['cam']],
    // OpenVibe.Casino (contracts 0.264.0): its account-event subscriptions at boot; export and deletion are above.
    ['casino', 'events.subscription.manage', 'openvibe.events', []],
    // OpenVibe.Tours and OpenVibe.Shoes (contracts 0.265.0): their account-event subscriptions at boot.
    ['tours', 'events.subscription.manage', 'openvibe.events', []],
    // Tours publishes its places, cities and walks to OpenVibe.Search as tours.index_document.* (contracts 0.274.0).
    ['tours', 'events.event.publish', 'openvibe.events', []],
    // Tours copies licensed Commons/Openverse thumbnails into its own Media tenant (no hotlinking), and asks OpenVibe.AI
    // for a cited place summary (Tours #106, 2026-11-08). New rows: no RESTORED_GRANTS or CHANGED_DEFAULT_NAMESPACES entry.
    ['tours', 'media.object.upload', 'openvibe.media', ['tours']],
    ...['ai.run.create', 'ai.run.read'].map((cap) => ['tours', cap, 'openvibe.ai', ['ai.summarize']]),
    ['shoes', 'events.subscription.manage', 'openvibe.events', []],
    // Shoes publishes its model pages to OpenVibe.Search as shoes.index_document.* (contracts 0.273.0, through its own
    // outbox and openvibe-publishing/search-feed).
    ['shoes', 'events.event.publish', 'openvibe.events', []],
    // OpenVibe Connect (contracts 0.279.0, Website Connect v0): its account-event subscriptions at boot. It publishes
    // nothing yet; export and deletion are above.
    ['connect', 'events.subscription.manage', 'openvibe.events', []],
    ['connect', 'identity.subject.resolve', SELF_AUDIENCE, []], // Bind named share invitations to immutable subjects.
    // Hooks that wait for your computer (CON-15, contracts 0.282.0): Connect publishes connect.hook.received, a
    // pointer to a webhook it keeps, and consumes it through its own subscription (retried up to seven days).
    ['connect', 'events.event.publish', 'openvibe.events', []],
    // "Tell me when it's back" (CON-17, 11-02): one notification, as app connect, to a person who asked when a share's
    // computer connects again. Nothing else of Network's notifications.
    ['connect', 'network.notifications.push', SELF_AUDIENCE, ['connect']],
    // OpenVibe.Report (contracts 0.237.0): it quotes Billing's read API and never computes money, so it holds the
    // stats read and the per-subject balance read; it subscribes to live.stream.ended and the frame beacon at boot.
    // It keeps nothing about people (no database and no account-data route), so it holds neither export nor deletion.
    ['report', 'billing.stats.read', 'openvibe.billing', []],
    ['report', 'billing.balance.read', 'openvibe.billing', []],
    ['report', 'events.subscription.manage', 'openvibe.events', []],
    // Report publishes its Rundown topic pages to OpenVibe.Search as report.index_document.* (contracts 0.275.0,
    // through its own outbox and openvibe-publishing/search-feed).
    ['report', 'events.event.publish', 'openvibe.events', []],
    // Sharing a report with a person: the sheet turns an @name into an account, as Blog's and News' do.
    ['report', 'identity.subject.resolve', SELF_AUDIENCE, []],
    // Creator analytics (12-16, openvibe.report/views and /api/v1/views/*): Report reads Media's view store with real=1
    // as a first-party service, and Media accepts any service token for its audience there. Without a grant Network
    // answered invalid_scope and every creator's /views page said the counts did not answer. Object reads are kept to
    // Report's own namespace (it stores no objects); the views API checks no namespace.
    ['report', 'media.object.read', 'openvibe.media', ['report']],
    // OpenVibe.Design's Arena runs Vision's UI check (contracts 0.235.0 vision.ui.check, first-party). Vision 0.1.0's
    // source still labels the route's guard vision.ui_check; its service must use the contract id before Arena calls it.
    ['design', 'vision.ui.check', 'openvibe.vision', []],
    // openvibe.markets' search by photo (plan §L.1: "photograph a thing → Vision names it → Markets finds it"): Vision's
    // ask on a picture the person chose; Markets keeps nothing of it and limits it per address and per day.
    ['markets', 'vision.image.ask', 'openvibe.vision', []],
    // Design publishes its icon and theme pages to OpenVibe.Search as design.index_document.* (contracts 0.275.0).
    ['design', 'events.event.publish', 'openvibe.events', []],
    // ai.generate for a pinned frame; ai.chat for one with a preference (Design #57, 10-31, L37: the chat passthrough is
    // what passes `prefer` to the router). Without ai.chat every unpinned frame was refused ("this token may not run
    // ai.chat") from 10-31 to 11-02.
    // Design's /create starts a deep dive on the person's behalf (workflow design.deep_dive), beside its frames.
    ['design', 'ai.run.create', 'openvibe.ai', ['ai.generate', 'ai.chat', 'design.deep_dive']],
    // The Exchange platform API's icon reference search (contracts 0.407.0, exchange.search.icons): Design asks
    // OpenVibe.AI for the references beside a glyph draft with its own service token, so no Exchange key is needed,
    // and reaches only POST /v1/search/icons. This grant was never granted or revoked before, so it needs no
    // RESTORED_GRANTS entry; the seed inserts it at boot.
    ['design', 'exchange.search.icons', 'openvibe.ai', []],
    // OpenVibe.Bench (contracts 0.238.0): the shared benchmark engine calls AI's generate route (namespace ai.generate)
    // to run its pinned rounds, and subscribes to the account events at boot; its export/deletion pair is with the
    // other services' above. It publishes bench.* events and answers no other service today, so no Search grant.
    ['bench', 'ai.run.create', 'openvibe.ai', ['ai.generate']],
    ['bench', 'events.subscription.manage', 'openvibe.events', []],
    // Bench's outbox publishes bench.round.finished, bench.judgement.recorded and bench.rating.changed (contracts
    // events/payloads). The publish grant was missing, so every event failed at the token endpoint ("not granted:
    // events.event.publish") and was retried for good: about 430 refused token requests an hour (found 2026-11-02).
    ['bench', 'events.event.publish', 'openvibe.events', []],
    // Bench's model watch (Bench B10): when a followed score moves beyond its interval, or a model overtakes the one
    // someone follows, Bench pushes that person one notification through Network as app 'bench' (Bench's
    // server/watch/watch.js resolves the watch's user id, then pushes with openvibe-sdk/notifications). Its own name
    // only, as Live's, Actor's and Today's: Bench holds nothing else of Network's notifications.
    ['bench', 'network.notifications.push', SELF_AUDIENCE, ['bench']],
    // OpenVibe.Design's Arena moves onto Bench (contracts 0.238.0): it creates tasks and rounds, reads rounds and boards,
    // and casts the Arena's judgements on openvibe.bench. The earlier vision.ui.check grant stays for its UI check.
    ['design', 'bench.task.create', 'openvibe.bench', []],
    ['design', 'bench.round.create', 'openvibe.bench', []],
    ['design', 'bench.round.read', 'openvibe.bench', []],
    ['design', 'bench.judgement.cast', 'openvibe.bench', []],
    ['design', 'bench.board.read', 'openvibe.bench', []],
    ['design', 'bench.entry.create', 'openvibe.bench', []],
    // Open item D8 (11-02): Design publishes a person's design as a static site on Space, acting for them
    // (X-OV-Subject): the person's "Designs" project and its sites, and the deploy of the page.
    ['design', 'space.site.manage', 'openvibe.space', []],
    ['design', 'space.deploy.create', 'openvibe.space', []],
    // Games plays the AI duel itself: two pinned local offers through ai.generate (plan §6).
    ['games', 'ai.run.create', 'openvibe.ai', ['ai.generate']],
    // Games submits each AI duel as a Bench task, two priced seat entries, and one automatic outcome.
    ...['bench.task.create', 'bench.round.create', 'bench.entry.create', 'bench.judgement.cast']
        .map((cap) => ['games', cap, 'openvibe.bench', []]),
    // Live measures its AI clip picks blind (item 151, Bench #105, the private kind live.clip): one task per held-out
    // stretch, a round per comparison, each policy's pick (or abstention) as an entry. It casts no judgements: people do.
    ...['bench.task.create', 'bench.round.create']
        .map((cap) => ['live', cap, 'openvibe.bench', []]),
    // An entry names the recording its clip was cut from, and Bench refuses one for a recording the submitting token is
    // not granted (item 151 C19, Bench #111: the token's ns, `rec:<recording_id>`, fails closed). Live submits its own
    // VODs, `vod_<id>`. The seed fills the namespaces of the existing row, which was [] (fillNs below).
    ['live', 'bench.entry.create', 'openvibe.bench', ['rec:vod_*']],
    // The consent registry (L24, 2026-10-31; contracts 0.256.0): a service asks before it uses a person's content or
    // likeness for AI or data, through POST /internal/consent/check. These are the first-party services that use
    // content today; the answer is cached at most 60 s and dropped on network.consent.changed, and a service that
    // cannot ask treats every purpose as off. None of these rows was ever granted or revoked before, so none needs a
    // RESTORED_GRANTS entry (that list is only for a default that was once revoked).
    ...['live', 'vision', 'ai', 'media-hub', 'cam', 'chat', 'actor'].map((svc) => [svc, 'network.consent.read', SELF_AUDIENCE, []]),
    // AI activity naming consent (plan-ai-activity-1217): approved producers recheck show_ai_activity and
    // show_me_as_lender through the dedicated network.ai_activity.read grant. This is separate from the legacy
    // content/likeness network.consent.read grants above (which keep their original purposes untouched).
    ...AI_ACTIVITY_CAPABILITY.approvedCallers.map((svc) => [svc, AI_ACTIVITY_CAPABILITY.id, SELF_AUDIENCE, []]),
    // The Agent Streams plan (S1, Contracts 0.298.0): Codes and Actor start and steer the person's agent stream on
    // OpenVibe.Live (live.agent_stream.publish, the audience openvibe.live). They act for the person and for nobody
    // else, so the grant is unscoped and the audience is Live's alone.
    // The Agent Streams plan (S1, Contracts 0.298.0): Codes and Actor start and steer the person's agent stream on
    // OpenVibe.Live (live.agent_stream.publish, the audience openvibe.live). They act for the person and for nobody
    // else, so the grant is unscoped and the audience is Live's alone.
    ['codes', 'live.agent_stream.publish', 'openvibe.live', []],
    ['actor', 'live.agent_stream.publish', 'openvibe.live', []],
    // The Agent Streams plan (S5, Contracts 0.303.0): Codes and Actor read the digest of the owner's Co-pilot
    // room on OpenVibe.Chat (chat.agent_digest.read) and run a poll in it (chat.agent_poll.write), the audience
    // openvibe.chat. They act for the person and for nobody else, so the grant is unscoped and the audience is
    // Chat's alone. A node token names its owner in on_behalf_of, so a digest is the owner's room and never
    // another person's: the grant gives the task's service the way in, not the room.
    ['codes', 'chat.agent_digest.read', 'openvibe.chat', []],
    ['actor', 'chat.agent_digest.read', 'openvibe.chat', []],
    ['codes', 'chat.agent_poll.write', 'openvibe.chat', []],
    ['actor', 'chat.agent_poll.write', 'openvibe.chat', []],
    // The Agent Streams plan (S6, Contracts 0.304.0): Codes reads the chat plays queue of the owner's room on
    // OpenVibe.Chat (chat.play_queue.read) and writes how each request ran (chat.play_queue.write), the audience
    // openvibe.chat. They act for the person and for nobody else, so the grant is unscoped and the audience is
    // Chat's alone. A token names its person, so the queue is the owner's room: the grant gives the task's
    // service the way in, not the queue.
    ['codes', 'chat.play_queue.read', 'openvibe.chat', []],
    ['codes', 'chat.play_queue.write', 'openvibe.chat', []],
    // The Agent Streams plan (S6, Contracts 0.314.0): the chat plays sandbox worker checks in with Live
    // (live.agent_sandbox.register, the audience openvibe.live) for the person whose stream it works. It is its own
    // service principal (`codes-sandbox`), never Codes: the worker runs as its own user with its own Network client,
    // and Live must be able to tell it from a person's Codes session. It acts for the person named in X-OV-Subject,
    // never for anyone else, so the grant is unscoped and the audience is Live's alone.
    ['codes-sandbox', 'live.agent_sandbox.register', 'openvibe.live', []],
    // The Agent Streams plan (S3, Contracts 0.300.0): Codes, Actor and Live write the report of an agent session on
    // OpenVibe.Report (report.session.write, the audience openvibe.report). They act for the person and for nobody
    // else, so the grant is unscoped and the audience is Report's alone. A desk session on a person's own machine
    // reports through Codes, which pairs the machine: no machine ever writes a report itself.
    // The grant is new (it was never granted and never revoked before), so it needs no RESTORED_GRANTS entry, and it
    // carries no namespaces, so it needs no CHANGED_DEFAULT_NAMESPACES entry either.
    ['codes', 'report.session.write', 'openvibe.report', []],
    ['actor', 'report.session.write', 'openvibe.report', []],
    ['live', 'report.session.write', 'openvibe.report', []],
    // HO6 (Contracts 0.342.0): an agent answers the mail sent to its own address. Actor's mail client
    // (server/mail/client.js) reads one letter, sends the reply the person approved and reads or sets the per-agent
    // answering switch, all on Mail's audience with the person in X-OV-Subject. Mail's internal routes
    // (server/http/agent-mail.js) guard exactly these three capabilities and nothing wider, and Media's test keeps
    // Actor out of its audience: this is the one service that answers mail for the person. The rows are new (never
    // granted or revoked before) and carry no namespaces, so no RESTORED_GRANTS or CHANGED_DEFAULT_NAMESPACES entry.
    ['actor', 'mail.agent.read', 'openvibe.mail', []],
    ['actor', 'mail.agent.reply', 'openvibe.mail', []],
    ['actor', 'mail.agent.answering', 'openvibe.mail', []],
];

// Grants obtainable only when the token request explicitly names the capability in `scope`. Omitting `scope` mints
// the audience's ordinary default grants and never these; naming one in `scope` mints it when its row is active and
// unexpired. Rows stay in DEFAULT_GRANTS and principal_grants so the schema, admin audit trail and grantsFor stay
// unchanged; direct token selection in issueToken filters them out of unscoped defaults.
// Live's private OCR socket capability (Live #1650 / Vision #377) is direct-service-only in the
// agent delegation ceiling. Vision #378 blocks svc:live on ordinary REST/MCP OCR and limits the grant to
// the non-retaining socket, and it must deploy BEFORE Network grants socket access.
const EXPLICIT_SCOPE_ONLY_GRANTS = [
    ['live', 'vision.text.read', 'openvibe.vision'],
    ['coupons', 'identity.subject.resolve', SELF_AUDIENCE],
];
const explicitScopeKey = (clientId, audience, capability) => `${clientId}|${audience}|${capability}`;
const EXPLICIT_SCOPE_ONLY = new Set(EXPLICIT_SCOPE_ONLY_GRANTS.map(([client, capability, audience]) => explicitScopeKey(client, audience, capability)));
function isExplicitScopeOnly(clientId, audience, capability) {
    return EXPLICIT_SCOPE_ONLY.has(explicitScopeKey(clientId, audience, capability));
}

// What a node principal (a person's own machine, paired with its credential) may do for its owner outside Network's
// own audience. The Agent Streams plan (S1, contracts 0.298.0): the desk publishes the person's agent stream on
// OpenVibe.Live, so the machine's token carries live.agent_stream.publish for the audience openvibe.live and names
// its owner (on_behalf_of). The machine acts for its owner, never for the person directly and never for anyone else.
const NODE_GRANTS = [
    ['openvibe.live', 'live.agent_stream.publish'],
    // Agent Streams S4: a desk asks OpenVibe.Chat for the sound of a line, in the owner's own voice.
    ['openvibe.chat', 'chat.tts.speak'],
    // Your own machine restreams for you (2027-01-01): it takes its owner's outputs, their keys sealed to it. OpenRestream
    // opens only its /own-machine routes to a machine's token; every other route answers openre.machine_only.
    ['openvibe.openre', 'openre.output.write'],
];

// Grants withdrawn by decision; applied at every boot so an old default can't come back.
const REVOKED_GRANTS = [
    ['live', 'network.coins.transfer', SELF_AUDIENCE],
    // The Live read mirror is retired (2026-10-05): Chat #25 removed the sender, Live the receiver.
    ['chat', 'live.chat_mirror.write', 'openvibe.live'],
    // The developer portal moved from Codes to Services (contracts 0.113.0): Codes owns no resources; Services
    // publishes the services.* events and reads its own resources in process. (Codes publishes again since 0.232.0.)
    ['services', 'codes.resource.read', 'openvibe.codes'],
    // The forum returned to Community (owner decision 2026-10-08, contracts 0.118.0): Space keeps only its sign-in
    // client. Its forum grants go (the forum's account data is Community's). Its account and subscription grants came
    // back with spaces (RESTORED_GRANTS, 2026-10-16).
    ['space', 'identity.subject.resolve', SELF_AUDIENCE],
    ['space', 'vip.resource.policy.evaluate', 'openvibe.vip'],
    ['space', 'events.event.read', 'openvibe.events'],
    ['space', 'network.blocks.read', SELF_AUDIENCE],
    // Plan L9 (2026-11-06): Host's Media grants come back for the screenshot pass (they went with the static
    // hosting engine in T20). They are in RESTORED_GRANTS below, scoped to the "host" namespace.
    ['services', 'host.resource.read', 'openvibe.host'],
];

// Default grants whose namespaces changed: a row still exactly as the old default seeded it is moved to
// the new list at boot, in this order (a row someone edited is left alone). Live's write grant lost
// chat.preferences when the namespace moved to Chat (Wave 6), then chat.tts_defaults (contracts 0.41.0).
// Default grants that REVOKED_GRANTS once revoked and that are defaults again. The seed below inserts with ON CONFLICT
// DO NOTHING, so a revoked row would otherwise stay revoked; only these named rows are restored (a grant a person revoked
// through grants-admin is never touched). Each entry must also be in DEFAULT_GRANTS and no longer in REVOKED_GRANTS.
const RESTORED_GRANTS = [
    // T20 step 2 (2026-10-12): Space publishes its static hosting events again (revoked when the forum left, 10-08).
    ['space', 'events.event.publish', 'openvibe.events'],
    // Spaces (Space#58, #59): Space subscribes to the account events again (revoked with the forum, 10-08).
    ['space', 'events.subscription.manage', 'openvibe.events'],
    // ...and answers account export and deletion for them again (Space#59, subscriptions verified 2026-10-16 20:20 UTC).
    ['space', 'network.account.export.contribute', SELF_AUDIENCE],
    ['space', 'network.account.deletion.confirm', SELF_AUDIENCE],
    // Codes publishes codes.task.* (contracts 0.232.0); revoked when the developer portal left it (0.113.0).
    ['codes', 'events.event.publish', 'openvibe.events'],
    // Plan L9 (2026-11-06): Host's Media grants are back (they went when the static hosting engine left Host in
    // T20): ovhost shots stores the screenshots it captures in OpenVibe.Media, in Host's own tenant.
    ['host', 'media.object.upload', 'openvibe.media'],
    ['host', 'media.object.read', 'openvibe.media'],
    ['host', 'media.object.list', 'openvibe.media'],
    ['host', 'media.object.delete', 'openvibe.media'],
    // 12-11: Space's deploy files go to its own Media namespace (SPACE_OBJECT_STORE=media); upload was revoked when the
    // forum left Space (10-08). Read, list and delete were never granted before, so the seed inserts them.
    ['space', 'media.object.upload', 'openvibe.media'],
];

const CHANGED_DEFAULT_NAMESPACES = [
    // 11-13 (plan §Z.9): an agent's video_analyze tool runs AI's video.analyze.
    ['actor', 'ai.run.create', 'openvibe.ai', ['ai.complete'], ['ai.complete', 'video.analyze']],
    ['chat', 'ai.run.create', 'openvibe.ai', ['chat.*'], ['chat.*', 'ai.complete']],
    ['live', 'network.modules.write', SELF_AUDIENCE, ['chat.preferences', 'chat.tts_defaults', 'live.profile'], ['chat.tts_defaults', 'live.profile']],
    ['live', 'network.modules.write', SELF_AUDIENCE, ['chat.tts_defaults', 'live.profile'], ['live.profile', 'live.stats']],
    ['live', 'network.modules.read', SELF_AUDIENCE, ['chat.preferences', 'chat.tts_defaults', 'live.profile'], ['live.profile', 'live.stats']],
    // contracts 0.56.0: live.loyalty (WS-K task 9).
    ['live', 'network.modules.write', SELF_AUDIENCE, ['live.profile', 'live.stats'], ['live.profile', 'live.stats', 'live.loyalty']],
    ['live', 'network.modules.read', SELF_AUDIENCE, ['live.profile', 'live.stats'], ['live.profile', 'live.stats', 'live.loyalty']],
    // contracts 0.406.0: live.layout, the signed-in person's picture-in-picture places (Live's /api/me/layout).
    ['live', 'network.modules.write', SELF_AUDIENCE, ['live.profile', 'live.stats', 'live.loyalty'], ['live.profile', 'live.stats', 'live.loyalty', 'live.layout']],
    ['live', 'network.modules.read', SELF_AUDIENCE, ['live.profile', 'live.stats', 'live.loyalty'], ['live.profile', 'live.stats', 'live.loyalty', 'live.layout']],
    ['chat', 'network.modules.read', SELF_AUDIENCE, ['chat.preferences'], CHAT_NAMESPACES],
    ['chat', 'network.modules.write', SELF_AUDIENCE, ['chat.preferences'], CHAT_NAMESPACES],
    // Tools' job results under each developer project's child namespace (WS-L task 5, Media namespaces WS-G task 2).
    ['tools', 'media.object.upload', 'openvibe.media', ['tools'], ['tools', 'tools.*']],
    ['tools', 'media.object.read', 'openvibe.media', ['tools'], ['tools', 'tools.*']],
    // OpenRestream's record-only streams record into OpenVibe.Video's tenant (plan 2026-10-22 §3 D1, OpenRestream#96).
    ['openre', 'media.object.upload', 'openvibe.media', ['live'], ['live', 'media-hub']],
    // Live runs media.analyze on OpenVibe.AI (WS-O task 5).
    ['live', 'ai.run.create', 'openvibe.ai', ['live.*', 'network.site_copy'], ['live.*', 'network.site_copy', 'media.analyze']],
    ['live', 'ai.run.read', 'openvibe.ai', ['live.*', 'network.site_copy'], ['live.*', 'network.site_copy', 'media.analyze']],
    // 12-11: and the Rundown's pictures (ai.image), refused namespace_denied until then.
    ['live', 'ai.run.create', 'openvibe.ai', ['live.*', 'network.site_copy', 'media.analyze'], ['live.*', 'network.site_copy', 'media.analyze', 'ai.image']],
    // OpenVibe.Pics alt text: MediaHub runs pics.describe_image on new pictures (AI workflow, local model first).
    ['media-hub', 'ai.run.create', 'openvibe.ai', ['media.analyze'], ['media.analyze', 'pics.describe_image']],
    // Caption translations: MediaHub's sweep drains viewer-queued ai.translate runs (M32 Review 7).
    ['media-hub', 'ai.run.create', 'openvibe.ai', ['media.analyze', 'pics.describe_image'], ['media.analyze', 'pics.describe_image', 'ai.translate']],
    // Search's embedder runs AI workflow ai.embed (contracts 0.234.0; POST /api/v1/embed for hybrid ranking).
    ['search', 'ai.run.create', 'openvibe.ai', ['research.*'], ['research.*', 'ai.embed']],
    // Move only the previous default; an operator's custom or revoked grant is not replaced or re-enabled.
    ['vision', 'ai.run.create', 'openvibe.ai', ['ai.complete'], ['ai.complete', 'ai.embed.clip']],
    // Plan L9 (2026-11-06): Host's Media rows move from the old host/host.* list to the host namespace alone, and
    // Blog's Media read reaches Host's tenant too, so the patch notes can read the shots Host captured.
    ['host', 'media.object.upload', 'openvibe.media', ['host', 'host.*'], ['host']],
    ['host', 'media.object.read', 'openvibe.media', ['host', 'host.*'], ['host']],
    ['host', 'media.object.list', 'openvibe.media', ['host', 'host.*'], ['host']],
    ['host', 'media.object.delete', 'openvibe.media', ['host', 'host.*'], ['host']],
    ['blog', 'media.object.read', 'openvibe.media', ['blog'], ['blog', 'host']],
    // Design's frames with a preference run ai.chat (Design #57, 10-31). Network #533 added it to the default; the
    // production row, seeded before, kept ['ai.generate'] (the seed never changes an existing row), so frames still
    // failed until this moved it.
    ['design', 'ai.run.create', 'openvibe.ai', ['ai.generate'], ['ai.generate', 'ai.chat']],
    // Design's /create starts a deep dive on the person's behalf (workflow design.deep_dive). The row above moved
    // production to ai.chat; this moves the same row to name the dive's workflow too.
    ['design', 'ai.run.create', 'openvibe.ai', ['ai.generate', 'ai.chat'], ['ai.generate', 'ai.chat', 'design.deep_dive']],
    // The shared image task (rich-content §4/§5, Network #751): the production Blog/Wiki rows were seeded before
    // image.picture joined their list, so the seed keeps the old namespaces. Move them once, explicitly.
    ['wiki', 'ai.run.create', 'openvibe.ai', ['wiki.*', 'research.*'], ['wiki.*', 'research.*', 'image.picture']],
    ['wiki', 'ai.run.read', 'openvibe.ai', ['wiki.*', 'research.*'], ['wiki.*', 'research.*', 'image.picture']],
    ['blog', 'ai.run.create', 'openvibe.ai', ['blog.*'], ['blog.*', 'image.picture']],
    ['blog', 'ai.run.read', 'openvibe.ai', ['blog.*'], ['blog.*', 'image.picture']],
];

async function ensureSchema(db) {
    // adr-012 rule 5: loyalty is not transferable between people, so nobody holds the transfer grant.
    for (const [client, cap, aud] of REVOKED_GRANTS) {
        await db.prepare("UPDATE principal_grants SET revoked_at = ov_now() WHERE client_id = ? AND capability = ? AND audience = ? AND revoked_at IS NULL").run(client, cap, aud);
    }
    for (const [client, cap, aud] of RESTORED_GRANTS) {
        await db.prepare("UPDATE principal_grants SET revoked_at = NULL WHERE client_id = ? AND capability = ? AND audience = ? AND granted_by = 'default' AND revoked_at IS NOT NULL").run(client, cap, aud);
    }
    for (const [client, cap, aud, was, now] of CHANGED_DEFAULT_NAMESPACES) {
        await db.prepare("UPDATE principal_grants SET namespaces = ? WHERE client_id = ? AND capability = ? AND audience = ? AND granted_by = 'default' AND namespaces = ?")
            .run(JSON.stringify(now), client, cap, aud, JSON.stringify(was));
    }
    const seed = db.prepare("INSERT INTO principal_grants (client_id, capability, audience, namespaces, granted_by) VALUES (?, ?, ?, ?, 'default') ON CONFLICT DO NOTHING");
    // A default grant that later gained namespaces fills them in on a row still seeded without any
    // (INSERT OR IGNORE alone would leave it at []); a row someone edited is left alone.
    const fillNs = db.prepare("UPDATE principal_grants SET namespaces = ? WHERE client_id = ? AND capability = ? AND audience = ? AND granted_by = 'default' AND namespaces = '[]'");
    for (const [client, cap, aud, ns] of DEFAULT_GRANTS) {
        if (!await db.prepare('SELECT 1 FROM oauth_clients WHERE client_id = ?').get(client)) continue;
        await seed.run(client, cap, aud, JSON.stringify(ns));
        if (ns.length) await fillNs.run(JSON.stringify(ns), client, cap, aud);
    }
    // Owner changes (expiry, reason, who revoked) and their audit trail (WS-D task 3).
    await require('./grants-admin').ensureSchema(db);
}

async function grantsFor(db, clientId, audience) {
    // An expired grant stops counting at once; grants-admin.expireDue() records the expiry. Capability ids are
    // always concrete: a malformed wildcard row (e.g. network.*) is not a grant and must never become a token
    // cap claim, since capabilities.grants expands a trailing .* over every capability in that namespace.
    return (await db.prepare('SELECT capability, namespaces FROM principal_grants WHERE client_id = ? AND audience = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ov_now()) ORDER BY capability')
        .all(clientId, audience)).map(r => ({ capability: r.capability, namespaces: JSON.parse(r.namespaces || '[]') }))
        .filter(g => !String(g.capability).includes('*'));
}

function sameSecret(a, b) {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/**
 * grant_type=client_credentials. Returns { status, body } (OAuth error shapes on failure).
 * `scope` (space-separated capability ids) narrows the token; omitted = every ordinary grant for the audience
 * (explicit-scope-only grants such as Live's vision.text.read must be named in `scope`).
 *
 * A run token (Codes C3): with `on_behalf_of` (a usr_ subject) the token names the person it acts for, and may live
 * up to two hours (`ttl`, at most MAX_RUN_TOKEN_TTL_S). Only a service that holds the consent grant for that audience
 * (ai.credential.manage — the grant that lets it store that person's key in OpenVibe.AI) may mint one: the token says
 * whose key and whose budget the run is, so the receiver can charge the person and no one else.
 *
 * The grant alone is not enough: the person must have signed in to THAT service (server/identity/run-tokens.js), and
 * the service must be within its limit for that person. A service that is compromised, or a bug in one, cannot speak
 * for a person who never signed in to it.
 */
async function issueToken(db, { clientId, clientSecret, audience, scope, privateKey, issuer, agent, settings, ctx, onBehalfOf = null, ttl = null }) {
    const client = await db.prepare('SELECT client_id, client_secret FROM oauth_clients WHERE client_id = ?').get(String(clientId || ''));
    if (!client || !sameSecret(client.client_secret, clientSecret)) return { status: 401, body: { error: 'invalid_client', error_description: 'Invalid client credentials' } };
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(client.client_id)) return { status: 400, body: { error: 'unauthorized_client', error_description: 'client id is not a service principal' } };
    // The service hosts an agent (plan T2 WS-Z2 slice 8): the agent's token, bounded by this service's own grants.
    if (agent !== undefined) {
        return await require('../developer/agent-tokens').mint(db, { agentId: agent, host: { kind: 'service', clientId: client.client_id }, audience, scope, privateKey, issuer,
            settings: settings || require('../developer/policy').settings(), ctx });
    }
    const aud = String(audience || '').trim();
    if (!aud) return { status: 400, body: { error: 'invalid_request', error_description: 'audience is required' } };
    const grants = await grantsFor(db, client.client_id, aud);
    const wanted = scope ? String(scope).split(/\s+/).filter(Boolean) : null;
    let chosen = wanted
        ? grants.filter(g => wanted.includes(g.capability))
        : grants.filter(g => !isExplicitScopeOnly(client.client_id, aud, g.capability));
    if (wanted && wanted.some(w => !chosen.find(g => g.capability === w))) {
        return { status: 400, body: { error: 'invalid_scope', error_description: `not granted: ${wanted.filter(w => !chosen.find(g => g.capability === w)).join(' ')}` } };
    }
    if (!chosen.length) return { status: 400, body: { error: 'invalid_scope', error_description: `no grants for audience ${aud}` } };
    // A run token: the person it acts for, and how long it may live.
    let person = null;
    let personUserId = null;
    let ttlS = TOKEN_TTL_S;
    if (onBehalfOf !== null && onBehalfOf !== undefined && onBehalfOf !== '') {
        person = String(onBehalfOf).trim();
        if (!USER_RE.test(person)) return { status: 400, body: { error: 'invalid_request', error_description: 'on_behalf_of must be a usr_ subject' } };
        // The consent grant, at this audience: at OpenVibe.AI the one that lets the service store that person's key;
        // at Network, acting for them in Connect (network.connect.act), and then the token carries that alone, so a
        // token naming a person never reaches Network's other internal routes.
        const consentCap = aud === SELF_AUDIENCE ? CONNECT_ACT : 'ai.credential.manage';
        if (!grants.find((g) => g.capability === consentCap)) {
            return { status: 403, body: { error: 'invalid_scope', error_description: 'not consented to act for a person' } };
        }
        if (aud === SELF_AUDIENCE) {
            chosen = chosen.filter((g) => g.capability === CONNECT_ACT);
            if (!chosen.length) return { status: 400, body: { error: 'invalid_scope', error_description: `a token naming a person at ${SELF_AUDIENCE} carries ${CONNECT_ACT} only` } };
        }
        // The person must have signed in to THIS service: a live refresh-token family of theirs for this client.
        // Without one the service may not speak for them (a compromised service could otherwise spend every
        // person's quota and run their stored keys).
        const consent = await runTokens.consentFor(db, client.client_id, person);
        if (!consent.ok) {
            return { status: 403, body: { error: 'consent_required', error_description: 'that person has not signed in to this service' } };
        }
        personUserId = consent.userId;
        // At most 120 run tokens an hour for one (service, person); past that the request is refused.
        const limit = await runTokens.mintLimit(db, { clientId: client.client_id, subject: person });
        if (!limit.ok) {
            return { status: 429, body: { error: 'rate_limited', error_description: 'too many run tokens for this person', retry_after: limit.retryAfter } };
        }
        const asked = ttl === null || ttl === undefined || ttl === '' ? TOKEN_TTL_S : Number(ttl);
        if (!Number.isFinite(asked) || asked < MIN_RUN_TOKEN_TTL_S || asked > MAX_RUN_TOKEN_TTL_S) {
            return { status: 400, body: { error: 'invalid_request', error_description: `ttl must be ${MIN_RUN_TOKEN_TTL_S}-${MAX_RUN_TOKEN_TTL_S} seconds` } };
        }
        ttlS = Math.floor(asked);
    } else if (ttl !== null && ttl !== undefined && ttl !== '') {
        return { status: 400, body: { error: 'invalid_request', error_description: 'ttl is for a token that acts for a person (on_behalf_of)' } };
    }
    const now = Math.floor(Date.now() / 1000);
    const claims = {
        iss: issuer, sub: `svc:${client.client_id}`, actor_type: 'service', aud: [aud],
        cap: chosen.map(g => g.capability),
        ns: [...new Set(chosen.flatMap(g => g.namespaces))],
        ...(person ? { on_behalf_of: person } : {}),
        iat: now, exp: now + ttlS, jti: `tok_${crypto.randomBytes(12).toString('hex')}`,
    };
    assertValid('identity.service-token-claims@1', claims);
    const token = serviceAuth.signServiceToken(claims, privateKey);
    if (person) {
        // The trace of the mint: the audit row (never the token) and the ledger the limit counts. A mint that
        // cannot be traced is not handed out.
        try {
            await runTokens.recordMint(db, { clientId: client.client_id, subject: person, userId: personUserId, jti: claims.jti, ttl: ttlS });
        } catch (e) {
            return { status: 503, body: { error: 'server_error', error_description: 'the run token could not be recorded' } };
        }
    }
    return { status: 200, body: { access_token: token, token_type: 'Bearer', expires_in: ttlS, scope: claims.cap.join(' ') } };
}

/** Audit hook for requireCapability: one counter row per (principal, route, auth, outcome). */
function recordDecision(db) {
    const up = db.prepare(`INSERT INTO principal_usage (principal, route, capability, auth, allowed, code, count) VALUES (?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(principal, route, auth, allowed, code) DO UPDATE SET count = principal_usage.count + 1, last_at = ov_now()`);
    return async ({ req, capability, principal, allowed, code }) => {
        const bearer = String(req.headers.authorization || '').startsWith('Bearer ');
        const auth = bearer ? 'service-token' : 'none';
        const who = principal ? principal.sub : 'unknown';
        try { await up.run(who, `${req.method} ${req.baseUrl || ''}${req.route ? req.route.path : req.path}`, capability, auth, allowed ? 1 : 0, code || ''); } catch { /* best effort */ }
    };
}

/**
 * Guard for a Network internal route: a service token holding `capability`, nothing else. `ownApp(req)`
 * returns the app id the request acts for; a service token may only act for its own app (svc:live ->
 * app_id 'live').
 */
function guard(capability, { ownApp, namespace, allowCouponsQa = false } = {}) {
    if (!capabilities.get(capability)) throw new Error(`unknown capability ${capability}`);
    let check = null;
    let record = null;
    return function principalGuard(req, res, next) {
        // The audit row for this request is written before its response leaves: the contracts' decision hooks
        // are synchronous while the insert is async, so the first res.end waits for the request's audits.
        const audits = [];
        req._ovAudits = audits;
        const end = res.end.bind(res);
        let ended = false;
        res.end = (...args) => {
            if (ended) return end(...args);
            ended = true;
            Promise.allSettled(audits).then(() => end(...args));
            return res;
        };
        if (!check) {
            record = recordDecision(req.app.locals.db);
            check = serviceAuth.requireCapability(capability, {
                getPublicKey: (r) => r.app.locals.publicKey,
                issuer: req.app.locals.config.jwt && req.app.locals.config.jwt.issuer,
                audience: SELF_AUDIENCE,
                namespace,
                // Denials are final here; an allow is recorded below, after the ownership check.
                onDecision: (d) => {
                    if (d.allowed) return;
                    const list = d.req && d.req._ovAudits;
                    if (list) list.push(record(d));
                    require('../observability').principalDenied(d);
                },
            });
        }
        check(req, res, () => {
            const principal = req.principal;
            // The mature identity scope also guards other reads and legacy-map writes. Coupons gets only the
            // two QA projection routes that explicitly opt in, not the rest of that capability's surface.
            const isCouponsIdentity = capability === 'identity.subject.resolve' && principal?.sub === 'svc:coupons';
            const denyCoupons = () => {
                audits.push(record({ req, capability, principal, allowed: false, code: 'capability.denied' }));
                require('../observability').principalDenied({ req, code: 'capability.denied' });
                return http.sendProblem(res, 403, 'capability.denied', { detail: 'QA classification is not granted for this request', ctx: req.ov });
            };
            if (isCouponsIdentity) {
                res.set('Cache-Control', 'no-store');
                if (!allowCouponsQa) return denyCoupons();
            }
            // Agent tokens (plan T2 WS-Z2 slice 8) act at the owning services; no Network route takes one yet.
            if (principal && /^agent:/.test(String(principal.sub))) {
                audits.push(record({ req, capability, principal, allowed: false, code: 'capability.denied' }));
                require('../observability').principalDenied({ req, code: 'capability.denied' });
                return http.sendProblem(res, 403, 'capability.denied', { detail: 'agent tokens are not accepted here', ctx: req.ov });
            }
            // Developer sandbox tokens (env: sandbox) are refused unless Network opted in as an audience
            // (DEV_SANDBOX_AUDIENCES); the signature was verified by check() above.
            if (principal) {
                const devPolicy = require('../developer/policy');
                const claims = devPolicy.unverifiedClaims(String(req.headers.authorization || '').slice(7).trim());
                const env = devPolicy.environmentDecision(claims, { acceptSandbox: devPolicy.settings(req.app.locals.config).sandboxAudiences.has(SELF_AUDIENCE) });
                if (!env.ok) {
                    audits.push(record({ req, capability, principal, allowed: false, code: env.code }));
                    require('../observability').principalDenied({ req, code: env.code });
                    return http.sendProblem(res, 401, env.code, { detail: env.reason, ctx: req.ov });
                }
            }
            if (ownApp && principal) {
                const app = ownApp(req);
                const self = String(principal.sub).replace(/^svc:/, '');
                if (app !== undefined && app !== self) {
                    audits.push(record({ req, capability, principal, allowed: false, code: 'capability.owner_denied' }));
                    require('../observability').principalDenied({ req, code: 'capability.owner_denied' });
                    return http.sendProblem(res, 403, 'capability.owner_denied', { detail: `${principal.sub} may only act for app_id '${self}'` });
                }
            }
            const allow = () => {
                audits.push(record({ req, capability, principal, allowed: true, code: null }));
                next();
            };
            if (isCouponsIdentity) {
                // This private projection stops immediately when its own grant is disabled, even if a previously
                // issued token has not reached its usual short expiry. Other capabilities keep their own policy.
                return grantsFor(req.app.locals.db, 'coupons', SELF_AUDIENCE).then(
                    (grants) => grants.some((g) => g.capability === capability) ? allow() : denyCoupons(),
                    next,
                );
            }
            allow();
        });
    };
}

/**
 * A guard that accepts any one of `caps`. The bearer's (unverified) claims only pick which capability's guard runs;
 * that guard then verifies the token and the capability in full, exactly as guard() alone does, and audits it.
 */
function guardAny(caps, opts) {
    const guards = caps.map((c) => [c, guard(c, opts)]);
    return function anyGuard(req, res, next) {
        const claims = require('../developer/policy').unverifiedClaims(String(req.headers.authorization || '').slice(7).trim());
        const held = claims && Array.isArray(claims.cap) ? claims.cap : [];
        const pick = guards.find(([c]) => capabilities.grants(held, c)) || guards[0];
        return pick[1](req, res, next);
    };
}

module.exports = { ensureSchema, issueToken, guard, guardAny, grantsFor, recordDecision, DEFAULT_GRANTS, EXPLICIT_SCOPE_ONLY_GRANTS, isExplicitScopeOnly, NODE_GRANTS, REVOKED_GRANTS, RESTORED_GRANTS, TOKEN_TTL_S, SELF_AUDIENCE };
