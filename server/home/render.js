'use strict';
const kit = require('openvibe-shared/kit');
const glyphs = require('openvibe-shared/glyphs');
const pictureSize = require('../../public/js/icon-sizes');
const arrowRight = glyphs.svg('arrow-right', { size: 16 });
const sectionIcon = (name) => kit.icon(name, { cls: 'ovk-heading-icon' });
// The phone FAQ's two drawings, the kit's own, once for all its cards: fourteen copies of the question mark were 2 KB of the page.
const faqSymbol = (name, id) => kit.icon(name).replace(/<svg[^>]*viewBox="([^"]+)"[^>]*>/, `<symbol id="${id}" viewBox="$1">`).replace('</svg>', '</symbol>');
const FAQ_SYMBOLS = faqSymbol('chevron', 'faq-c') + faqSymbol('help', 'faq-q');
const cache = require('openvibe-shared/cache-policy');
// The openvibe.network home page: the static shell (public/index.html) with the network and the
// tool catalog rendered into it on the server, so the page is complete without JavaScript and
// always matches what openvibe.tools actually offers (catalog via server/domains/catalog.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const seo = require('openvibe-shared/seo');
const icons = require('openvibe-shared/icons');
const showcase = require('openvibe-shared/showcase');
const toolsCatalog = require('../domains/catalog');
const activity = require('./activity');
const homePopular = require('./popular');
const boost = require('../boost');
// The look before first paint (openvibe-shared look-boot, plan L42): the shell carries the marker and this
// puts the script there, above the stylesheets, in the page the server renders.
const lookBoot = require('../look-boot');

const SHELL = path.join(__dirname, '..', '..', 'public', 'index.html');
const esc = seo.esc;
const icon = (name, size) => `<span class="ov-icon" data-icon="${esc(name)}" data-ovi="${esc(icons.resolve(name))}" data-fx="none" style="--ovi-size:${size}px" aria-hidden="true">${pictureSize.svg(icons.svg(name), size)}</span>`;

// The sites come from the frame's list (server/frame/sites.js): a site is open only when its service's
// public domain serves the service itself (Network's exposure overlay), so the home page, the navbar and
// "Opening next" always agree with what is actually running.
const { LISTED, GROUPS, groupOf, fullName } = require('../frame/sites');
const pageLinks = require('../frame/page-links');
const contracts = require('openvibe-contracts');
const social = require('openvibe-shared/social');
// OpenRestream is its own name, never "OpenVibe.OpenRestream" (the owner, 2026-10-28).
const siteName = (site) => (site.name.includes('.') ? site.name : fullName(site));
const OPEN = LISTED.filter((site) => site.status === 'open' && site.id !== 'network');
// How many places the network lists: every open entry, this front door included, the same count the menu, /sites and
// the Frame's pulse/online answer (server/sites/page.js updates with it). Pics and Download count; Media, Homes and
// Bench are merged sections, not entries.
// One number for the whole page: until 2026-11-06 the sites heading counted without the front door and the link under it
// with it, so a phone showed "51 sites, one front door" above "All 52 sites" (the owner: "why isn't this count just
// dynamic"). It always was computed; it now has one definition.
const SITE_COUNT = LISTED.filter((site) => site.status === 'open').length;
const SOON = LISTED.filter((site) => site.status !== 'open');
const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen', 'Twenty'];
const inWords = (n) => WORDS[n] || String(n);
const ACCOUNT = [
    ['live', 'Go live and keep your VODs', 'Stream from a browser tab, clip the good parts, earn channel points and restream to other platforms.', 'https://openvibe.live/'],
    ['tools', 'Tool results that stick around', 'Results stay for an hour. Signed in, they stay for a day and your recent tools follow you.', 'https://openvibe.tools/'],
    ['account', 'One sign-in', 'Sign in once. Every OpenVibe site recognises you, including the ones you have not visited yet.', '/login'],
    ['theme', 'Themes that follow you', 'Pick or build a theme and every site wears it.', '/themes'],
    ['history', 'History across sites', 'Streams you watched, tools you used and pastes you opened, in one list you control.', '/history'],
    ['bell', 'One notification inbox', 'Alerts from every site in one bell, with optional push.', '/notifications'],
];
const POPULAR = ['yt', 'convert', 'mergepdf', 'jsonfmt', 'mp3', 'dns', 'whois', 'compress', 'fancy', 'ssl', 'logo', 'regex'];

// The front door (plan T11, D93): what people come to do, each a real link to where it starts. `k` holds the words
// the hero's search box matches (public/index.html); a query that names no intent strongly goes to the tool search.
const INTENTS = [
    ['vibe', 'fa-brain', 'Ask Vibe', 'Questions, research and tasks in plain words: OpenVibe\'s assistant, with your chats kept.', 'https://openvibe.chat/vibe', 'ask vibe question questions answer explain research chatgpt claude gemini chat-gpt'],
    ['live', 'fa-tower-broadcast', 'Go live', 'From a browser tab. No OBS, no follower minimum.', 'https://openvibe.live/broadcast', 'go live stream streaming broadcast camera webcam screen obs whip rtmp twitch'],
    ['tools', 'fa-screwdriver-wrench', 'Get something done', '', 'https://openvibe.tools/', 'tool tools convert pdf mp3 mp4 video audio image compress resize dns whois json regex download youtube'],
    ['chat', 'fa-comments', 'Chat', 'Group chats with AI members, servers with text and voice channels, pictures and DMs.', 'https://openvibe.chat/', 'chat talk message messages dm room rooms friends group server servers channel channels voice discord slack ai bot members'],
    ['paste', 'fa-paste', 'Share a paste', 'Text, code or a screenshot behind one short link.', 'https://openvibe.community/new', 'paste share code snippet text link screenshot pastebin gist'],
    ['tips', 'fa-hand-holding-heart', 'Get tips on stream', 'A tip page, paid messages, text-to-speech and alerts in OBS, on any platform.', 'https://openvibe.tips/', 'tip tips tipping donate donation donations superchat paid message tts text to speech alerts overlay obs streamlabs'],
    ['vip', 'fa-gem', 'Start a membership', 'Plans with perks across OpenVibe, like Patreon, and subscriptions to your own software.', 'https://openvibe.vip/', 'vip membership memberships subscribe subscription subscriptions patreon perks members only supporters license'],
    ['games', 'fa-gamepad', 'Play', 'Browser games that already know you.', 'https://openvibe.games/', 'play game games gaming multiplayer'],
    ['blog', 'fa-pen-nib', 'Write', 'A blog of your own, with drafts, scheduling and feeds.', 'https://openvibe.blog/write', 'write blog post posts article publish newsletter'],
    ['space', 'fa-wand-magic-sparkles', 'Make an app', 'Describe it and OpenVibe AI builds it on your account, with its own data, AI and server code.', 'https://openvibe.space/spaces/new', 'app apps make build builder space spaces website site page no-code gpt gpts chatgpt custom quiz poll guestbook game'],
    ['wiki', 'fa-book-open', 'Look it up', 'Wiki pages with sources and history.', 'https://openvibe.wiki/', 'wiki learn read knowledge research look'],
    ['services', 'fa-server', 'Build on OpenVibe', 'One console for projects, keys, grants and the API docs of every service.', 'https://openvibe.services/', 'build api sdk developer developers oauth webhook webhooks app integrate console platform'],
    ['codes', 'fa-code', 'Code with any agent', 'Claude Code, Codex, OpenCode or your own model on one task, with hand-offs.', 'https://openvibe.codes/', 'code coding agent agents ai claude codex opencode deepseek harness contribute'],
    ['ai', 'fa-robot', 'Compare AI models', 'Which AI does each job best, what it costs and how fast it is: the Bench results, on Report.', 'https://openvibe.report/ai', 'ai artificial intelligence benchmark benchmarks bench leaderboard comparison llm gpt claude gemini which-ai best-ai'],
    ['actor', 'fa-user-astronaut', 'Give a task to an agent', 'Actor picks the best agent for it, works on a desk you can watch and take over, and shows the cost and why.', 'https://openvibe.actor/', 'agent agents ai assistant task tasks automate automation router openrouter delegate'],
    ['bot', 'fa-desktop', 'Put your computer to work', 'Desks for your agents, a spare laptop as a desk host, and the AI models you run (Ollama, LM Studio) for your own work.', 'https://openvibe.link/machines', 'computer computers pc laptop desktop desk desks machine machines ollama lmstudio llama gpu homelab node'],
    ['work', 'fa-briefcase', 'Find work', 'Jobs from open boards in one search, each linked to where you apply.', 'https://openvibe.work/', 'job jobs work career hiring remote employment apply listings'],
    ['food', 'fa-utensils', 'Eat well for less', 'Food near you, meal plans and recipes for your budget, and delivery apps compared.', 'https://openvibe.food/', 'food eat meal meals grocery groceries recipe recipes foodbank pantry delivery doordash ubereats grubhub instacart hellofresh'],
    ['quest', 'fa-ranking-star', 'Earn badges', 'Quests across the network for the things you already do there.', 'https://openvibe.quest/', 'quest quests badge badges achievement achievements rewards opencoins earn'],
    ['rent', 'fa-house', 'Rent a place', 'Every rental site in one search, and one board for what you find there.', 'https://openvibe.rent/', 'rent rental rentals apartment apartments room house flat lease parking storage equipment craigslist zillow zumper'],
    ['homes', 'fa-house-chimney', 'Buy a home', 'Every for-sale site in one search, with county records and a mortgage calculator.', 'https://openvibe.homes/', 'home homes house houses sale realestate realtor redfin zillow mortgage property records land'],
    ['video', 'fa-film', 'Watch and upload videos', 'Upload or record a video and get AI captions, chapters and cuts, plus OpenVibe.Live\'s past streams.', 'https://openvibe.video/', 'video videos upload record vod vods recording recordings replay replays clip clips past stream streams highlights vlog captions'],
    ['pics', 'fa-image', 'Share pictures', 'Upload a picture and get links to share or embed it anywhere, in any size.', 'https://openvibe.pics/', 'picture pictures image images photo photos imgur upload host embed gif album albums alt text'],
    ['media-hub', 'fa-cloud-arrow-up', 'Keep and share files', 'A 25 GB drive with share links and folder backups.', 'https://openvibe.download/', 'download files drive upload share link storage backup sync cloud send mediafire mega'],
    ['zone', 'fa-box-archive', 'Store files in buckets', 'Private S3-compatible storage zones for your projects, with keys you scope and quotas you set.', 'https://openvibe.zone/', 'storage s3 bucket buckets object storage files backup backups rclone aws zone data upload'],
    ['play', 'fa-trophy', 'Climb the leaderboards', 'This week\'s leaders and the achievements you have unlocked in every OpenVibe game, now part of OpenVibe.Games.', 'https://openvibe.games/leaderboards', 'leaderboard leaderboards achievement achievements score scores ranking rank high score trophy games play'],
    ['inventory', 'fa-shirt', 'Wear what you earn', 'One inventory for the items you earn across OpenVibe, worn on every site.', 'https://openvibe.my/inventory', 'inventory items cosmetics name effect particles hat voice badge collect equip wear profile'],
    ['watch', 'fa-bell', 'Get told when it changes', 'Watch a page, a feed or an API and hear when your value moves.', 'https://openvibe.watch/', 'watch monitor alert alerts notify change changes price drop feed rss tracker uptime'],
    ['help', 'fa-life-ring', 'Get help', 'Every OpenVibe site\'s questions answered, and a person when they are not.', 'https://openvibe.help/', 'help support faq question questions ticket contact problem how'],
];

// The site whose visits rank an intent (the owner's plan L43: "the most popular things to do now, from the numbers").
// One site counts once: Ask Vibe and Chat are both openvibe.chat, so Chat carries its number; pictures and files are
// openvibe.video's products, so Video does. An intent with no site of its own keeps its place after the ranked ones.
const INTENT_SITE = { vibe: null, paste: 'community', video: 'media-hub', pics: null, 'media-hub': null };
const siteOfIntent = (id) => (Object.prototype.hasOwnProperty.call(INTENT_SITE, id) ? INTENT_SITE[id] : id);
const fmtVisits = (n) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));
/** The intents, most visited first this week; the first five say how many visits. Unknown numbers keep the order. */
function rankedIntents(popularity, paymentsOpen = false) {
    const available = paymentsOpen ? INTENTS : INTENTS.filter(([id]) => id !== 'tips' && id !== 'vip');
    const visits = (id) => { const s = siteOfIntent(id); const n = s && popularity ? Number(popularity[s]) : NaN; return Number.isFinite(n) && n > 0 ? n : 0; };
    if (!popularity) return available.map((it) => ({ it, n: 0 }));
    return available.map((it, i) => ({ it, n: visits(it[0]), i })).sort((a, b) => (b.n - a.n) || (a.i - b.i));
}

function intents(catalog, popularity = null, paymentsOpen = false) {
    const toolsLine = catalog.tools.length ? `Convert, compress, look up or download: ${catalog.tools.length} tools that just open.` : 'Convert, compress, look up or download: free tools that just open.';
    const ranked = rankedIntents(popularity, paymentsOpen);
    return `<ul class="intents" data-ovk-scroll aria-label="What you can do here${popularity ? ', most visited this week first' : ''}">${ranked.map(({ it: [id, fa, verb, line, href, k], n }, pos) => `<li><a class="intent" href="${esc(href)}" data-id="${esc(id)}" data-k="${esc(k)}">${intentTile(id)}<span><b>${esc(verb)}</b><small>${esc(line || toolsLine)}</small>${pos < 5 && n >= 10 ? `<em class="intent-n">${esc(fmtVisits(n))} visits this week</em>` : ''}</span></a></li>`).join('')}</ul>`;
}

// The network as an orbit (the owner, 2026-10-28: the hero was "ugly af, boring… not easy to understand… nice animated
// visuals"): the mark in the middle, the six most used sites on the inner ring and ten more on the outer, the rings
// turning slowly in opposite directions while each site's icon stays upright. Pure CSS transforms (cheap to draw), and
// still under reduced motion. Every open site is in the sites section below; this shows the shape of the network.
const SHORT = (site) => site.name.replace(/^OpenVibe\./, '');
function orbit() {
    const inner = OPEN.slice(0, 6), outer = OPEN.slice(6, 16);
    const node = (site, i, n, big) => `<a class="orb-node${big ? ' is-big' : ''}" href="https://${esc(site.host)}/" style="--i:${i};--n:${n}" title="${esc(siteName(site))}: ${esc(site.tagline || '')}" aria-label="${esc(siteName(site))}"><span class="orb-face">${icon(site.icon, big ? 26 : 20)}${big ? `<span class="orb-name">${esc(SHORT(site))}</span>` : ''}</span></a>`;
    return `<div class="orbit" role="group" aria-label="The OpenVibe network: ${SITE_COUNT} sites around one account">
<div class="orb-glow" aria-hidden="true"></div>
<div class="orb-ring r2">${outer.map((s, i) => node(s, i, outer.length, false)).join('')}</div>
<div class="orb-ring r1">${inner.map((s, i) => node(s, i, inner.length, true)).join('')}</div>
<a class="orb-core" href="#network"><span class="ov-mark" data-size="64" data-variant="network" style="width:64px;height:64px"></span><b>${SITE_COUNT} sites</b><small>one account</small></a>
</div>`;
}

// The hero (the owner, 12-18: "I wish the actual OpenVibe network home page was that cool [as the new YouTube banner]",
// "AI. Agents. Bots. Code. Community. Compare. Games. Live. Video. Services. Exchange. And way more"): the headline is
// those words, each a link to its own site in its own light (more doors than a tagline, and real internal links for
// search engines), then the panel of the sites behind the words with their LIVE/AI badges, and a slow belt of every
// open site's tile under it. App tiles are openvibe-shared ov-icons (the menu's own), so the page and the menu match.
const ovIcons = require('openvibe-shared/ov-icons');
const SITE_BY_ID = new Map(LISTED.map((site) => [site.id, site]));
const appIcon = (site) => (site.id === 'media-hub' ? 'video' : site.icon || site.id);
// A tile points at one shared symbol (ovIcons.use + the page's sprite, emitted once with the belt): the menu's look at
// a fraction of the bytes (appHtml inlines each SVG: 61 sites twice in the belt made the page 350 KB).
// 12-18 (the owner: "These look dumb as all Vs no labels"): every tile names its icon (data-icon, data-ovi). ov-icons.js
// mount() redraws any .ov-icon without a name as the OpenVibe V, so the sprite's own glyph was replaced on every tile.
const tileName = (name, size) => `<span class="ov-appicon" style="--ova-h:${ovIcons.hue(name)};--ova-size:${size}px" aria-hidden="true"><span class="ov-icon" data-icon="${esc(ovIcons.resolve(name))}" data-ovi="${esc(ovIcons.resolve(name))}"><svg viewBox="0 0 48 48"><use href="#ovi-${esc(ovIcons.resolve(name))}"/></svg></span></span>`;   // the in-head .ov-appicon size sets each repeated sprite's first box
const tileOf = (site, size) => tileName(appIcon(site), size);
const HERO_WORDS = [
    ['AI', 'expert', '#d9c8ff', '#a77bff', '#6d3fd6'], ['Agents', 'actor', '#c7d2ff', '#7c8cff', '#3f4fd0'],
    ['Bots', 'bot', '#bff3ff', '#38bdf8', '#0b6c9c'], ['Code', 'codes', '#b6fff0', '#2dd4bf', '#0d7f70'],
    ['Community', 'community', '#c8ffd4', '#4ade80', '#15803d'], ['Compare', 'compare', '#f5ffb5', '#d4e157', '#6b7a10'],
    ['Games', 'games', '#ffe7ad', '#ffb347', '#a35c00'], ['Live', 'live', '#ffc2cf', '#ff4d6d', '#c0173a'],
    ['Video', 'media-hub', '#ffd9c2', '#ff8a5c', '#b4461d'], ['Services', 'services', '#ffc8f0', '#f472b6', '#b0237a'],
    ['Exchange', 'exchange', '#e5ccff', '#c084fc', '#7e2fc4'],
];
// The task cards wear the tile of the site each one opens (the menu's own icons, not Font Awesome; 12-18).
const INTENT_SITE_ICON = { vibe: 'chat', paste: 'community', ai: 'report', bot: 'link', play: 'games', 'media-hub': 'download', video: 'media-hub', homes: 'rent' };
function intentIcon(id) {
    const want = INTENT_SITE_ICON[id] || id;
    const site = SITE_BY_ID.get(want);
    return site ? appIcon(site) : want;
}
const intentTile = (id) => tileName(intentIcon(id), 36);
function heroWords() {
    const words = HERO_WORDS.map(([word, id, a, b, c]) => {
        const site = SITE_BY_ID.get(id);
        if (!site || site.status !== 'open') return null;
        return `<a class="hw" href="https://${esc(site.host)}/" style="--a:${a};--b:${b};--c:${c}" title="${esc(siteName(site))}: ${esc(site.tagline || '')}">${esc(word)}.</a>`;
    }).filter(Boolean);
    const more = Math.max(0, SITE_COUNT - words.length);
    return `<h1 class="hero-words"><span class="hero-eyebrow">OpenVibe is</span> ${words.join(' ')} <a class="hw-more" href="#network">+${more} more</a></h1>`;
}
// 12-18 23:4x: the showcase (server/home/showcase.js) replaces the panel of nine tiles (the owner: "redesign badges",
// "centers in or zooms on each site … a cool animated visual"); its badges sit under the tile, never over the glyph.
const { showcase: heroShowcaseHtml } = require('./showcase');
function heroShowcase(a) {
    const popularity = a.popularity;
    return heroShowcaseHtml({
        siteById: SITE_BY_ID, tileOf, siteName, hueOf: (site) => ovIcons.hue(appIcon(site)),
        visits: (id) => { const v = popularity ? Number(popularity[id]) : NaN; return Number.isFinite(v) && v > 0 ? v : 0; }, fmtVisits,
        liveNow: () => activity.liveNow(a),
    });
}
const BELT_SCRIPT = fs.readFileSync(path.join(__dirname, 'belt-client.js'), 'utf8');
// The home rests when nobody is there (rest-client.js): inlined at the top of <body>, before the showcase reads it.
const REST_SCRIPT = fs.readFileSync(path.join(__dirname, 'rest-client.js'), 'utf8');
/** A static, scrollable list of every open site. The browser may animate copies, never the only links. */
function belt() {
    const sites = LISTED.filter((site) => site.status === 'open');
    const tile = (site) => {
        const name = esc(siteName(site));
        return `<a class="belt-app" href="https://${esc(site.host)}/" title="${name}" aria-label="${name}">${tileOf(site, 48)}</a>`;
    };
    const half = Math.ceil(sites.length / 2);
    const row = (list, dir) => `<div class="belt-row belt-${dir}"><div class="belt-track">${list.map(tile).join('')}</div></div>`;
    const names = [...new Set([...sites.map(appIcon), ...INTENTS.map(([id]) => intentIcon(id))])];
    return `${ovIcons.sprite(names)}<div class="belt" data-ov-fold="belt"><button class="belt-toggle" type="button" aria-controls="home-site-belt" hidden>Pause motion</button><div class="belt-window" id="home-site-belt" role="region" aria-label="Every OpenVibe site" tabindex="0"><div class="belt-lanes">${row(sites.slice(0, half), 'l')}${row(sites.slice(half), 'r')}</div></div></div><script id="home-site-belt-script">${BELT_SCRIPT}</script>`;
}

const fmtViewers = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
const fmtCount = (n) => Number(n).toLocaleString('en-US');
// A picture that fails to load (a stream's first thumbnail is written a few seconds after it goes live) falls back to
// the avatar when there is one, else to an empty tile, never the browser's broken-image icon.
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
// A Media object is stored at full size: ask its resize ladder for the width drawn here (96 for the 36 px face, 640
// for a 320 px card picture). Any other picture address — a Live thumbnail, an avatar from another host, one already
// sized — is used unchanged. The full-size address stays in data-full: if Media cannot resize it, the picture retries
// the original once before the existing fallback.
const mediaW = (src, w) => (/^https:\/\/openvibe\.media\/o\/med_[0-9A-Za-z]+$/.test(String(src || '')) ? `${src}?w=${w >= 288 ? 640 : w >= 72 ? 160 : 96}` : src);
const img = (src, fallback, w, h) => {
    const sized = mediaW(src, w);
    const full = sized === src ? '' : ` data-full="${esc(src)}"`;
    return `<img src="${esc(sized)}" alt="" loading="lazy" decoding="async" width="${w}" height="${h}"${full} data-fallback="${esc(fallback || BLANK)}" onerror="if(this.dataset.full&&this.src!==this.dataset.full){this.src=this.dataset.full;return}this.src=this.dataset.fallback">`;
};
function rightNow(a) {
    // Rich cards (the owner, 2026-10-28: "more compact, bigger, like YouTube… a preview… view count… the uploader and
    // avatar… rich content"): a 16:9 picture with its length or LIVE badge, a play button and what happens in it on hover,
    // then the channel's picture, the title, and views and when. Four across on a computer, two on a tablet, a row to swipe
    // on a phone.
    const ago = (ms) => {
        if (!ms) return '';
        const s = Math.max(0, (Date.now() - ms) / 1000);
        const [n, u] = s < 3600 ? [Math.max(1, Math.round(s / 60)), 'minute'] : s < 86400 ? [Math.round(s / 3600), 'hour'] : s < 86400 * 30 ? [Math.round(s / 86400), 'day'] : [Math.round(s / (86400 * 30)), 'month'];
        return `${n} ${u}${n === 1 ? '' : 's'} ago`;
    };
    // A number the source or the view store actually recorded, 0 included; an absent counter (null/undefined) says nothing.
    const views = (n) => {
        if (n === null || n === undefined || n === '') return '';
        const v = Number(n);
        return Number.isFinite(v) && v >= 0 ? `${fmtViewers(v)} view${v === 1 ? '' : 's'}` : '';
    };
    const face = (src) => (src ? img(src, null, 36, 36) : '<span class="vc-noface"></span>');
    const viewAttrs = (viewRef) => (viewRef ? ` data-ov-view="${esc(viewRef)}" data-ov-view-site="network"` : '');
    // Hand the existing Shared count place its already-read public count.
    const blogCount = (p) => p.viewRef ? `<span class="now-post-views"${Number.isSafeInteger(p.views) && p.views >= 0 ? ` data-ov-views="${p.views}"` : ''} data-ov-view-count>${esc(views(p.views))}</span>` : '';
    const card = ({ url, thumb, badge, len, about, avatar, title, who, whoUser, line, cls = '', viewRef = null }) => {
        const whoHtml = !who ? '' : `<small>${/^[A-Za-z0-9_.-]{1,40}$/.test(String(whoUser || '')) ? `<span data-ov-user="${esc(whoUser)}">${esc(who)}</span>` : esc(who)}</small>`;
        return `<li><a class="vcard${cls}" href="${esc(url)}"${viewAttrs(viewRef)}>
<span class="vc-thumb">${thumb ? img(thumb, avatar, 320, 180) : '<span class="now-noimg"></span>'}${badge || ''}${len ? `<span class="vc-len">${esc(len)}</span>` : ''}<span class="vc-play" aria-hidden="true"><i>${PLAY}</i></span>${about ? `<span class="vc-about">${esc(about)}</span>` : ''}</span>
<span class="vc-meta">${face(avatar)}<span class="vc-text"><b>${esc(title)}</b>${whoHtml}${line ? `<small>${esc(line)}</small>` : ''}</span></span></a></li>`;
    };
    // A block's head (ask 364, 2026-11-11: the owner's "overhaul … more organized"): its name in sentence case with
    // its own mark and how many, and one short link to the rest (its full name in the title) that never wraps.
    const head = (title, n, href, more, short, mark) => `<div class="now-head"><h3 class="now-h">${mark}<span>${title}</span>${n ? `<em class="now-n">${n}</em>` : ''}</h3>`
        + `<a class="now-more" href="${esc(href)}" title="${esc(more)}" aria-label="${esc(more)}">${esc(short)}<i>${CHEVRON}</i></a></div>`;
    const MARK = { live: '<span class="now-h-live" aria-hidden="true"></span>', recs: `<span class="now-h-ic">${icon('video', 16)}</span>`, shots: `<span class="now-h-ic">${icon('image', 16)}</span>` };
    const rail = (title, href, more, cards, id = '', short = 'All', mark = MARK.recs) => (cards.length ? `<div class="now-block${cards.length === 1 ? ' is-one' : ''}"${id ? ` id="${id}"` : ''}>${head(title, cards.length, href, more, short, mark)}<ul class="now-rail" data-ovk-scroll>${cards.join('')}</ul></div>` : '');

    const live = a.live.map((s) => card({ url: s.url, thumb: s.thumb || s.avatar, badge: `<span class="now-badge"><i></i>LIVE${s.viewers ? ` · ${esc(fmtViewers(s.viewers))}` : ''}</span>`, avatar: s.avatar, title: s.title, who: s.name, whoUser: s.username, line: s.category, viewRef: s.viewRef }));
    // Nobody live: one honest line and the way to start, not an empty 16:9 player (a phone saw a blank screen of it).
    const quiet = a.live.length ? '' : kit.empty({ icon: 'live', title: 'Nobody is live right now.', text: 'Go live from your browser, with no OBS and no follower minimum.', action: { href: 'https://openvibe.live/broadcast', label: 'Go live', icon: 'video' } });
    const recs = (a.recordings || []).map((r) => card({ url: r.url, thumb: r.thumb, len: r.length, about: r.about, avatar: r.avatar, title: r.title, who: r.channel, whoUser: r.username, line: [views(r.views), ago(r.at)].filter(Boolean).join(' · '), viewRef: r.viewRef }));
    const shots = (a.pastes || []).filter((p) => p.shot).slice(0, 4).map((p) => card({ url: p.url, thumb: p.shot, avatar: p.avatar, title: p.title, who: p.by || 'Screenshot', whoUser: p.username, line: [views(p.views), p.likes ? `${p.likes} like${p.likes === 1 ? '' : 's'}` : '', ago(p.at)].filter(Boolean).join(' · '), cls: ' is-shot', viewRef: p.viewRef }));
    const texts = (a.pastes || []).filter((p) => !p.shot);

    const list = (items, render) => `<ul class="now-list">${items.map(render).join('')}</ul>`;
    // A column with nothing to show is left out.
    const col = (items, title, render, href, more) => (items.length ? `<div class="now-col"><h3 class="ovk-titled">${sectionIcon('grid')}${title}</h3>${list(items.slice(0, 3), render)}${kit.button({ href, label: more, icon: 'forward', kind: 'quiet' })}</div>` : '');
    const cols = [
        col(texts, 'New pastes', (p) => `<li><a href="${esc(p.url)}"${viewAttrs(p.viewRef)}><b>${esc(p.title)}</b><small>${[p.kind, views(p.views), p.summary].filter(Boolean).map(esc).join(' · ')}</small></a></li>`, 'https://openvibe.community/', 'OpenVibe.Community'),
        // A post with its cover beside it (12-12, UI note 598).
        col(a.posts, 'From the blog', (p) => `<li><a${p.image ? ' class="now-post"' : ''} href="${esc(p.url)}"${viewAttrs(p.viewRef)}>${p.image ? `<span class="now-post-pic">${img(p.image, null, 112, 63)}</span>` : ''}<span class="now-post-t"><b>${esc(p.title)}</b>${p.summary ? `<small>${esc(p.summary)}</small>` : ''}${blogCount(p)}</span></a></li>`, 'https://openvibe.blog/', 'OpenVibe.Blog'),
        col(a.jobs || [], 'New jobs', (j) => `<li><a href="${esc(j.url)}"><b>${esc(j.title)}</b><small>${[j.where, j.board ? `via ${j.board}` : ''].filter(Boolean).map(esc).join(' · ')}</small></a></li>`, 'https://openvibe.work/', 'Every job on OpenVibe.Work'),
        // 12-18 (the owner: "data aggregates sites, deals, compare, reviews"): deals and places beside the coupon codes.
        col(a.deals || [], 'Fresh deals', (d) => `<li><a href="${esc(d.url)}"><b>${esc(d.title)}</b>${d.store ? `<small>${esc(d.store)}</small>` : ''}</a></li>`, 'https://openvibe.deals/', 'OpenVibe.Deals'),
        col(a.codes || [], 'Fresh coupon codes', (c) => `<li><a href="${esc(c.url)}">${c.code ? `<code class="now-code">${esc(c.code)}</code>` : ''}<b>${esc(c.title)}</b></a></li>`, 'https://openvibe.coupons/', 'OpenVibe.Coupons'),
        col(a.places || [], 'Places to review', (p) => `<li><a href="${esc(p.url)}"><b>${esc(p.title)}</b><small>${[p.kind ? p.kind[0].toUpperCase() + p.kind.slice(1) : '', p.summary].filter(Boolean).map(esc).join(' · ')}</small></a></li>`, 'https://openvibe.reviews/', 'OpenVibe.Reviews'),
    ].filter(Boolean);
    return `<section class="sc-sec now" data-ov-fold="now" aria-labelledby="h-now"><h2 id="h-now" class="now-title"><span class="now-dot" aria-hidden="true"></span>Right now on OpenVibe</h2>
<p class="sc-lede now-lede">Live streams, new recordings and posts from across OpenVibe, updated every minute.</p>
${live.length ? rail('Live now', 'https://openvibe.live/', 'All channels on OpenVibe.Live', live, 'now-live', 'All channels', MARK.live) : quiet}
${nowParts([
        ['recs', 'Recordings', rail('Latest recordings', 'https://openvibe.video/', 'Watch on OpenVibe.Video', recs, 'now-recs', 'OpenVibe.Video', MARK.recs)],
        ['shots', 'Screenshots', rail('New screenshots', 'https://openvibe.community/', 'OpenVibe.Community', shots, 'now-shots', 'Community', MARK.shots)],
        ['posts', 'Posts, jobs and deals', cols.length ? `<div class="now-grid" data-ovk-scroll id="now-posts">${cols.join('\n')}</div>` : ''],
    ])}</section>`;
}

// What is new, under what is live: every part shown (the owner, 2026-10-31: never hide content to shorten); on a phone
// (600 px and under) the rails and the columns each scroll sideways, and a row of chips jumps to a part. With one part
// there are no chips.
function nowParts(parts) {
    const shown = parts.filter(([, , html]) => html);
    if (shown.length < 2) return shown.map(([, , html]) => html).join('\n');
    // A phone (600 px and under) shows one part at a time (ask 364/367, 2026-11-11: "self-contained tabs, so the page
    // isn't so freaking huge"): the radios carry the choice, so it works before and without any script.
    const radios = shown.map(([id], i) => `<input type="radio" class="now-tab-r" name="now-part" id="now-tab-${id}" value="${id}"${i === 0 ? ' checked' : ''}>`).join('');
    const tabs = shown.map(([id, label]) => `<label for="now-tab-${id}">${esc(label)}</label>`).join('');
    return `${radios}<div class="now-tabs" role="presentation">${tabs}</div>\n${shown.map(([id, , html]) => html.replace(/^<div class="(now-block|now-grid)"/, `<div class="$1" data-now-part="${id}"`)).join('\n')}`;
}

// The lower half (tools, what an account adds, what opens next, the questions, the developers' links): a phone shows
// one part at a time as tabs under "More about OpenVibe" (showcase.parts, the same tabs as every page: the owner,
// 2026-11-11, "self-contained tabs, so the page isn't so freaking huge … at least on mobile"); every section stays in
// the HTML with its own heading, and a wider screen stacks them as before.
function moreParts(parts) {
    const shown = parts.filter(([, , html]) => html);
    if (shown.length < 2) return shown.map(([, , html]) => html).join('\n');
    const items = shown.map(([id, label, html]) => ({ id, label, html: html.replace(/^<section class="([^"]*)" id="([^"]*)"/, '<section class="$1" id="$2" data-more-part') }));
    return `<div class="more" data-ov-fold="more"><h2 class="more-pick-h">${sectionIcon('grid')}More about OpenVibe</h2>\n${showcase.parts({ name: 'more', front: true, label: 'More about OpenVibe', items })}</div>`;
}

// The five things people do now (plan L43; designed by Opus 2026-11-11): a ranked list, each row its place, the site's
// own mark, the reason Report gives and the number behind it (growth when it is rising, else the week's opens; a number
// Report did not send is left out). The order and the numbers are Report's; when Report does not answer the fixed
// starter list is used and the section says so in data-source. A phone reads it as rows, a computer as five cards.
// This page draws no icon font: the marks are the shared icons' inline SVG (icon() above), and the rising arrow is drawn here.
const PLAY = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
const CHEVRON = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
const TREND_UP = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>';
/** The number behind a row: "+44%" or "35×" this week when it is rising, else the week's opens; '' when Report sent none. */
function popFigure(it) {
    const g = Number(it.growth_7d_pct);
    if (/rising/i.test(it.reason) && Number.isFinite(g) && g > 0) {
        const big = g >= 200 && Number(it.opens_prev_7d) > 0;
        const v = big ? `${Math.round(Number(it.opens_7d) / Number(it.opens_prev_7d))}×` : `+${g}%`;
        return `<span class="pop-n is-up" title="${esc(big ? `${v} last week's opens` : `${v} on last week`)}">${TREND_UP}${esc(v)}</span>`;
    }
    const n = Number(it.opens_7d);
    return Number.isFinite(n) && n > 0 ? `<span class="pop-n" title="${esc(`${n.toLocaleString('en-US')} opens this week`)}">${esc(fmtVisits(n))}<small>opens</small></span>` : '';
}
function popularNow() {
    const p = homePopular.peek();
    const items = Array.isArray(p.items) ? p.items.slice(0, 5) : [];
    if (!items.length) return '';
    const lede = p.source === 'report'
        ? "Ranked from OpenVibe.Report's numbers: what people opened today and this week."
        : 'A fixed starter list while OpenVibe.Report is away.';
    const row = (it, i) => `<li><a class="pop-row" href="${esc(it.url)}"><span class="pop-rank" aria-hidden="true">${i + 1}</span>`
        + `<span class="pop-ic" aria-hidden="true">${SITE_BY_ID.get(it.id) ? tileOf(SITE_BY_ID.get(it.id), 36) : icon(it.icon || it.id, 20)}</span>`
        + `<span class="pop-t"><b>${esc(it.name)}</b><small>${esc(it.reason)}</small></span>${popFigure(it)}</a></li>`;
    return `<section class="sc-sec pop" id="popular" data-source="${esc(p.source)}" data-ov-fold="popular" aria-labelledby="h-popular"><h2 id="h-popular" class="ovk-titled">${sectionIcon('grid')}Five things people do now</h2><p class="sc-lede">${esc(lede)}</p><ol class="pop-list">${items.map(row).join('')}</ol></section>`;
}

// The hero's numbers: only what Network read itself within the last minute (server/home/activity.js); a number it
// could not read is left out rather than guessed.
function numbers(catalog, a) {
    const c = a.counts || {};
    const onAir = activity.liveNow(a);
    const items = [
        c.services ? [fmtCount(c.services.up), 'services up', `of ${c.services.live} checked`, '/status'] : null,
        [String(SITE_COUNT), 'sites, one account', '', '#network'],
        catalog.tools.length ? [fmtCount(catalog.tools.length), 'online tools', '', 'https://openvibe.tools/'] : null,
        c.accounts ? [fmtCount(c.accounts), 'accounts', '', '/login?tab=register'] : null,
        onAir ? [fmtCount(onAir), onAir === 1 ? 'stream live now' : 'streams live now', '', 'https://openvibe.live/'] : null,
    ].filter(Boolean);
    return `<section class="net-num" aria-labelledby="h-num"><h2 id="h-num" class="ovk-titled">${sectionIcon('grid')}OpenVibe in numbers</h2><ul>${items.map(([n, label, note, href]) => `<li><a href="${esc(href)}"><b>${esc(n)}</b><span>${esc(label)}${note ? ` <small>${esc(note)}</small>` : ''}</span></a></li>`).join('')}</ul><p class="net-num-more"><a href="/stats">Every site's numbers, open to everyone ${arrowRight}</a></p></section>`;
}

// The kit (openvibe-shared/showcase, /shared/showcase.css) owns the sections, cards and icon styles; this is only what
// it does not draw: the "Right now" columns and the tool and "Opening next" chips.
const CSS = `
.now-quiet{display:flex;gap:12px;align-items:flex-start;margin:14px 0 0;padding:14px 16px;border:1px dashed var(--border,#1f2d47);border-radius:14px;color:var(--text-secondary,#96a7c2)}
.now-quiet i{color:var(--live-red,#ef4444);margin-top:3px}
.now-quiet b{color:var(--text-primary,#e6edf7)}

.home-fold{margin:14px 0 0;border:1px solid var(--border,#1f2d47);border-radius:14px;background:var(--bg-card,#131c2e)}
.home-fold>summary{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:48px;padding:0 16px;cursor:pointer;font-weight:700;list-style:none}
.home-fold>summary::-webkit-details-marker{display:none}
.home-fold>summary span{color:var(--text-muted,#7386a3);font-weight:600;font-size:.86rem}
.home-fold>summary::after{content:"";width:8px;height:8px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(45deg);margin-left:8px;flex:none}
.home-fold[open]>summary::after{transform:rotate(-135deg)}
.home-fold>div,.home-fold>section{padding:0 16px 14px}
.home-fold .sc-sec{margin:0;padding:0}
.home-dev{padding-top:0}
.home-rows{list-style:none;margin:14px 0 0;padding:0;border:1px solid var(--border,#1f2d47);border-radius:14px;background:var(--bg-card,#131c2e)}
.home-rows li+li{border-top:1px solid var(--border,#1f2d47)}
.home-rows a{display:flex;gap:12px;align-items:flex-start;padding:12px 16px;color:inherit;text-decoration:none}
.home-rows a:hover b{color:var(--accent-light,#60a5fa)}
.home-rows b{display:block;font-size:.98rem}
.home-rows small{display:block;color:var(--text-secondary,#96a7c2);font-size:.86rem;line-height:1.45}
.faq-item>summary{list-style:none;cursor:pointer;min-height:44px;display:flex;align-items:center}
.faq-item>summary::-webkit-details-marker{display:none}
.faq-item>summary h3{margin:0}
@media (max-width:599px){#network .sc-apps{grid-template-columns:repeat(4,minmax(0,1fr))}}

#faq{margin-bottom:56px}#developers .sc-grid{grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
.home-chips{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 0;padding:0;list-style:none}
.home-chips>li>a{display:inline-flex;align-items:center;gap:7px;padding:6px 12px 6px 7px;border-radius:999px;border:1px solid var(--border,rgba(255,255,255,.1));font-size:13.5px;font-weight:600;color:inherit;text-decoration:none}
.home-chips>li>a:hover,.home-chips>li>a:focus-visible{border-color:var(--accent,#3b82f6);outline:0}
.home-chips.soon>li>a{color:var(--text-secondary,#a8b3c4);border-style:dashed}
.home-more{margin:14px 0 0;font-size:13.5px}.home-more a{font-weight:600;color:var(--accent-light,#60a5fa);text-decoration:none}
.now>h2{display:flex;align-items:center;gap:10px}.now-dot{position:relative;width:10px;height:10px;border-radius:50%;background:var(--live-red,#ef4444)}
.now-dot::after{content:"";position:absolute;inset:0;border-radius:50%;background:rgba(239,68,68,.6);pointer-events:none;animation:now-pulse 2s infinite}
body.is-resting .now-dot::after{animation:none}
@keyframes now-pulse{0%{transform:scale(1);opacity:1}70%,100%{transform:scale(3);opacity:0}}
.now-grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fill,minmax(min(300px,100%),1fr));margin-top:14px}
.now-col{display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:16px;border:1px solid var(--border,rgba(255,255,255,.08));background:var(--bg-secondary,#111826);min-width:0}
.now-col h3{font-size:12px;font-weight:800;letter-spacing:.7px;text-transform:uppercase;color:var(--text-muted,#7d8aa0);margin:0}
.now-streams{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}
.now-stream{position:relative;display:flex;flex-direction:column;gap:3px;color:inherit;text-decoration:none;min-width:0}
.now-stream img,.now-noimg{width:100%;aspect-ratio:16/9;height:auto;object-fit:cover;border-radius:10px;background:var(--bg-hover,#1c2a44);display:grid;place-items:center;font-size:26px;color:var(--accent-light,#60a5fa)}
.now-stream b{font-size:14px;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.now-stream small{color:var(--text-secondary,#a8b3c4);font-size:12.5px}
.now-stream:hover b,.now-list a:hover b{color:var(--accent-light,#60a5fa)}
.now-badge{position:absolute;top:8px;left:8px;display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:6px;background:#dc2626;color:#fff;font-size:12px;font-weight:800;letter-spacing:.4px}
.now-badge i{width:6px;height:6px;border-radius:50%;background:#fff}
.now-empty .now-noimg{border:1px dashed var(--border-light,#2c3d5c);background:transparent}
.now-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.now-list a{display:block;color:inherit;text-decoration:none}.now-list b{display:block;font-size:14px;line-height:1.35}
.now-list a.now-post{display:grid;grid-template-columns:112px minmax(0,1fr);gap:12px;align-items:center}.now-post-pic{display:block;aspect-ratio:16/9;border-radius:8px;overflow:hidden;background:var(--bg-tertiary,#1c2230)}.now-post-pic img{display:block;width:100%;height:100%;object-fit:cover}.now-post-t{display:block;min-width:0}
.now-post-views{display:block}.now-post-views:empty{display:none}
.now-list small{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.now-list small,.now-post-views{color:var(--text-secondary,#a8b3c4);font-size:12.5px;line-height:1.4;margin-top:2px}
.now-more{margin-top:auto;font-size:13px;font-weight:600;color:var(--accent-light,#60a5fa);text-decoration:none}
.now-rec{display:flex!important;gap:10px;align-items:flex-start}.now-rec img,.now-rec .now-noimg{flex:none;width:112px;height:63px;object-fit:cover;border-radius:8px;background:var(--bg-hover,#1c2a44);display:block}
.now-rec>span{min-width:0}.now-rec b{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.now-block{margin-top:22px}.now-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:12px}
.now-head h3{font-size:12px;font-weight:800;letter-spacing:.7px;text-transform:uppercase;color:var(--text-muted,#7d8aa0);margin:0}.now-head .now-more{margin:0}
.now-rail{list-style:none;margin:0;padding:0;display:grid;gap:18px;grid-template-columns:repeat(4,minmax(0,1fr))}
@media (max-width:980px){.now-rail{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:600px){.now-rail{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:12px;margin:0 -16px;padding:2px 16px 8px;scrollbar-width:none;overscroll-behavior-x:contain}.now-rail::-webkit-scrollbar{display:none}.now-rail>li{flex:0 0 min(80%,320px);scroll-snap-align:start}}
/* Phones (2026-10-29): the blog, jobs and code columns are one row that scrolls sideways like the rails above them, and
   what signing in adds is a line each (the sentences are on the wider screens and on Help). */
@media (max-width:600px){.now-grid{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:12px;margin:14px -16px 0;padding:2px 16px 8px;scrollbar-width:none;overscroll-behavior-x:contain}.now-grid::-webkit-scrollbar{display:none}.now-grid>.now-col{flex:0 0 min(84%,340px);scroll-snap-align:start}#account .home-rows small{display:none}#account .home-rows a{min-height:48px;align-items:center}}
.vcard{display:flex;flex-direction:column;gap:10px;color:inherit;text-decoration:none;min-width:0;border-radius:16px;outline-offset:4px}
.vc-thumb{position:relative;display:block;aspect-ratio:16/9;border-radius:14px;overflow:hidden;background:var(--bg-hover,#1c2a44);box-shadow:0 1px 0 rgba(255,255,255,.04) inset}
.vc-thumb img,.vc-thumb .now-noimg{display:block;width:100%;height:100%;object-fit:cover;transition:transform .6s cubic-bezier(.2,.7,.2,1);border-radius:0}
.vcard.is-shot .vc-thumb img{object-fit:cover;object-position:top}
.vc-len{position:absolute;right:8px;bottom:8px;padding:2px 7px;border-radius:6px;background:rgba(0,0,0,.78);color:#fff;font:700 12px/1.4 Inter,system-ui,sans-serif;transition:opacity .25s}
.vc-play{position:absolute;inset:0;display:grid;place-items:center;opacity:0;transition:opacity .25s;pointer-events:none}
.vc-play i{width:54px;height:54px;border-radius:50%;display:grid;place-items:center;background:rgba(0,0,0,.55);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);color:#fff;font-size:18px;padding-left:3px;box-sizing:border-box;transform:scale(.75);transition:transform .35s cubic-bezier(.2,1.4,.3,1)}
.vc-about{position:absolute;left:0;right:0;bottom:0;padding:34px 12px 10px;background:linear-gradient(transparent,rgba(0,0,0,.88));color:#fff;font-size:12.5px;line-height:1.4;opacity:0;transform:translateY(10px);transition:opacity .3s,transform .35s cubic-bezier(.2,.7,.2,1);pointer-events:none}
@media (hover:hover){.vcard:hover .vc-thumb img,.vcard:focus-visible .vc-thumb img{transform:scale(1.06)}.vcard:hover .vc-play,.vcard:focus-visible .vc-play{opacity:1}.vcard:hover .vc-play i,.vcard:focus-visible .vc-play i{transform:none}.vcard:hover .vc-about,.vcard:focus-visible .vc-about{opacity:1;transform:none}.vcard:hover .vc-about~.vc-len,.vcard:hover .vc-len:has(~.vc-about){opacity:0}.vcard:hover b{color:var(--accent-light,#60a5fa)}}
.vc-meta{display:flex;gap:10px;align-items:flex-start;min-width:0}
.vc-meta img,.vc-noface{flex:none;width:36px;height:36px;border-radius:50%;object-fit:cover;background:var(--bg-hover,#1c2a44)}
.vc-text{display:flex;flex-direction:column;min-width:0;gap:1px}
.vc-text b{font-size:15px;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;transition:color .2s}
.vc-text small{color:var(--text-secondary,#a8b3c4);font-size:13px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vcard .now-badge{z-index:1}
.vcard.now-empty .vc-thumb{border:1px dashed var(--border-light,#2c3d5c);background:transparent}.vcard.now-empty .now-noimg{display:grid;place-items:center;font-size:28px;color:var(--accent-light,#60a5fa);background:transparent}
.now .now-grid{margin-top:26px}
/* Right now, v2 (ask 364): a title with the live dot, one line under it, each block's head says what it is, how many,
   and a short way to the rest; one live stream fills the row; on a phone the parts are tabs. */
.now-title{display:flex;align-items:center;gap:10px}
/* 12-18 (the owner: "remove wasted empty space"): the hero ends at its panel and Right now starts right under it */
section.hero{padding-bottom:14px}
.hero-sky .app-panel{margin-bottom:0}
.sc-sec.now{margin-top:6px;padding-top:12px}
/* The visual peek has no links; the real directory is a native disclosure, including without JS. */
.home-fade{display:flex;flex-direction:column;margin-top:4px}
.home-fade-preview{order:-1;max-height:320px;overflow:hidden;-webkit-mask-image:linear-gradient(#000 25%,transparent 94%);mask-image:linear-gradient(#000 25%,transparent 94%)}
.home-fade-preview li{display:flex;align-items:center;justify-content:center;gap:6px;min-width:0;padding:8px 4px;text-align:center}
.home-fade-preview svg{width:36px;height:36px;flex:none}
.home-fade-preview b{min-width:0;overflow-wrap:anywhere}
@media (max-width:599px){.home-fade-preview li{flex-direction:column}}
.home-fade-disclosure[open]+.home-fade-preview{display:none}
.home-fade-btn{position:relative;list-style:none;display:flex;align-items:center;justify-content:center;gap:8px;width:fit-content;min-height:44px;margin:-34px auto 0;padding:0 18px;border-radius:999px;border:1px solid var(--border-light,rgba(255,255,255,.14));background:var(--bg-secondary,#111826);color:var(--text-primary,#e6edf7);font-weight:700;font-size:14px;cursor:pointer;box-shadow:0 10px 28px rgba(0,0,0,.28)}
.home-fade-btn::-webkit-details-marker{display:none}
.home-fade-btn::after{content:"";width:7px;height:7px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:translateY(-2px) rotate(45deg);transition:transform .25s ease}
.home-fade-disclosure[open] .home-fade-btn{margin:12px auto 16px}
.home-fade-disclosure[open] .home-fade-btn::after{transform:translateY(2px) rotate(-135deg)}
.home-fade-btn:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}
.home-fade .hf-less,.home-fade-disclosure[open] .hf-more{display:none}
.home-fade-disclosure[open] .hf-less{display:inline}
html[data-ov-motion="off"] .home-fade-btn::after{transition:none}
@media (prefers-reduced-motion:reduce){.home-fade-btn::after{transition:none}}
.now-lede{margin-top:4px}
.now-head{align-items:center;margin-bottom:10px}
.now-h{display:flex;align-items:center;gap:8px;min-width:0;margin:0;font-size:16px;font-weight:800;letter-spacing:-.01em;text-transform:none;color:var(--text-primary,#e6edf7)}
.now-h-live{width:9px;height:9px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 4px rgba(239,68,68,.18);flex:none}
.now-h-ic{display:grid;place-items:center;width:26px;height:26px;border-radius:8px;font-size:12px;color:var(--accent-light,#60a5fa);background:color-mix(in srgb,var(--accent,#3b82f6) 14%,transparent);flex:none}
.now-n{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;font:700 12px/1 Inter,system-ui,sans-serif;font-style:normal;color:var(--text-muted,#7d8aa0);background:color-mix(in srgb,var(--text-primary,#fff) 7%,transparent)}
.now-head .now-more{display:inline-flex;align-items:center;gap:6px;flex:none;min-height:36px;padding:0 4px 0 10px;border-radius:10px;white-space:nowrap;font-size:13px;font-weight:650;color:var(--accent-light,#60a5fa);text-decoration:none}
.now-head .now-more:hover,.now-head .now-more:focus-visible{background:color-mix(in srgb,var(--accent,#3b82f6) 12%,transparent)}
.now-head .now-more i{font-size:11px;transition:transform .2s}
.now-head .now-more:hover i{transform:translateX(2px)}
.now-tab-r,.now-tabs{display:none}
@media (max-width:600px){
.now-block.is-one .now-rail>li{flex:0 0 100%}
.now-tabs{display:flex;gap:4px;margin:22px 0 0;padding:4px;border-radius:14px;background:color-mix(in srgb,var(--text-primary,#fff) 5%,transparent);overflow-x:auto;scrollbar-width:none}.now-tabs::-webkit-scrollbar{display:none}
.now-tabs label{flex:1 0 auto;display:grid;place-items:center;min-height:40px;padding:0 14px;border-radius:10px;font-size:13.5px;font-weight:700;color:var(--text-secondary,#a8b3c4);white-space:nowrap;cursor:pointer;transition:background .2s,color .2s}
.now:has(#now-tab-recs:checked) .now-tabs label[for="now-tab-recs"],.now:has(#now-tab-shots:checked) .now-tabs label[for="now-tab-shots"],.now:has(#now-tab-posts:checked) .now-tabs label[for="now-tab-posts"]{background:var(--bg-card,#16213a);color:var(--text-primary,#e6edf7);box-shadow:0 1px 0 rgba(255,255,255,.05),0 2px 8px rgba(0,0,0,.3)}
.now-tab-r:focus-visible+.now-tabs{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}
.now:has(#now-tab-recs:checked) [data-now-part]:not([data-now-part="recs"]),.now:has(#now-tab-shots:checked) [data-now-part]:not([data-now-part="shots"]),.now:has(#now-tab-posts:checked) [data-now-part]:not([data-now-part="posts"]){display:none}
.now .now-block[data-now-part],.now .now-grid[data-now-part]{margin-top:14px}
}
.now-pick,.more-pick{display:none}
/* On a wide page each part has its own heading. Hide the umbrella heading (including the kit's icon-heading
   display rule), leaving no gap. On a phone it still names the tabs. */
.more[data-ov-fold]>h2.more-pick-h{display:none}
@media (max-width:600px){
.now-pick,.more-pick{display:flex;gap:8px;overflow-x:auto;margin:22px -16px 0;padding:2px 16px 4px;scrollbar-width:none;overscroll-behavior-x:contain}.now-pick::-webkit-scrollbar,.more-pick::-webkit-scrollbar{display:none}
.now-pick a,.more-pick a{display:inline-flex;align-items:center;flex:none;min-height:44px;padding:0 15px;border-radius:999px;border:1px solid var(--border,rgba(255,255,255,.1));color:var(--text-secondary,#a8b3c4);font-size:13.5px;font-weight:650;white-space:nowrap;text-decoration:none}
.now-pick a:hover,.now-pick a:focus-visible,.more-pick a:hover,.more-pick a:focus-visible{color:var(--text-primary,#e6edf7);border-color:var(--accent,#3b82f6)}
.now-pick a:focus-visible,.more-pick a:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}
.now .now-block[data-now-part],.now .now-grid[data-now-part]{margin-top:22px}
.more[data-ov-fold]>h2.more-pick-h{display:flex;margin:40px 0 0;padding:0 16px;font-size:clamp(1.25rem,5vw,1.5rem);font-weight:800;letter-spacing:-.02em}.more-pick{margin:10px 0 0;padding:2px 16px 4px}
[data-now-part],[data-more-part]{scroll-margin-top:72px}
}
.now-code{display:inline-block;margin:0 0 3px;padding:1px 7px;border-radius:6px;border:1px dashed var(--accent,#3b82f6);color:var(--accent-light,#60a5fa);font:700 12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.3px}
.now-list b{overflow-wrap:anywhere}
.pop-list{list-style:none;margin:14px 0 0;padding:0;display:grid;gap:8px;counter-reset:none}
.pop-row{display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;align-items:center;gap:10px;min-height:52px;padding:7px 12px 7px 8px;border-radius:14px;border:1px solid var(--border,rgba(255,255,255,.08));background:color-mix(in srgb,var(--bg-secondary,#101828) 80%,transparent);color:inherit;text-decoration:none;transition:border-color .15s ease,transform .15s ease}
.pop-row:hover,.pop-row:focus-visible{border-color:var(--accent,#3b82f6)}
.pop-row:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}
.pop-rank{display:grid;place-items:center;width:24px;font-size:13px;font-weight:800;color:var(--text-muted,#7d8aa0);font-variant-numeric:tabular-nums}
.pop-list li:first-child .pop-rank{color:var(--accent-light,#60a5fa)}
.pop-ic{display:grid;place-items:center;width:36px;height:36px;border-radius:10px;color:var(--accent-light,#60a5fa);font-size:16px}
.pop-ic:not(:has(.ov-appicon)){background:color-mix(in srgb,var(--accent,#3b82f6) 14%,transparent)}
.pop-t{display:grid;gap:2px;min-width:0}
.pop-t b{font-size:14.5px;line-height:1.3;overflow-wrap:anywhere}
.pop-t small{font-size:12.5px;line-height:1.35;color:var(--text-secondary,#a8b3c4)}
/* 12-18 (the owner: the numbers "look weird or lesser"): one quiet pill, rising or not */
.pop-n{display:inline-flex;align-items:center;gap:4px;justify-self:end;padding:3px 9px;border-radius:999px;font-size:12.5px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--text-secondary,#a8b3c4);background:color-mix(in srgb,var(--text-primary,#e6edf7) 7%,transparent);white-space:nowrap}
.pop-n small{font-size:12px;font-weight:600;color:var(--text-muted,#7d8aa0)}
.pop-n.is-up{display:inline-flex;align-items:center;gap:4px;color:var(--success-text,var(--success,#22c55e));background:color-mix(in srgb,var(--success,#22c55e) 13%,transparent)}
.pop-n.is-up i{font-size:12px}
@media (min-width:861px){
.pop-list{grid-template-columns:repeat(5,minmax(0,1fr));gap:12px}
.pop-row{grid-template-columns:auto minmax(0,1fr);grid-template-rows:auto auto 1fr;align-items:start;gap:10px 10px;min-height:0;height:100%;padding:14px;position:relative}
.pop-row:hover{transform:translateY(-2px)}
.pop-rank{position:absolute;top:12px;right:12px;width:auto}
.pop-ic{grid-column:1;grid-row:1}
.pop-t{grid-column:1/-1;grid-row:2}
.pop-n{grid-column:1/-1;grid-row:3;justify-self:start;align-self:end}
.pop-n.is-up{justify-content:flex-start}
}
@media (prefers-reduced-motion:reduce){.pop-row{transition:none}.pop-row:hover{transform:none}}
.net-num{margin-top:18px;padding:16px 18px;border-radius:16px;border:1px solid var(--border,rgba(255,255,255,.08));background:color-mix(in srgb,var(--bg-secondary,#101828) 85%,transparent)}
.net-num h2{font-size:12px;font-weight:800;letter-spacing:.7px;text-transform:uppercase;color:var(--text-muted,#7d8aa0);margin:0 0 10px}
.net-num ul{list-style:none;margin:0;padding:0;display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(min(140px,100%),1fr))}
.net-num-more{margin:12px 0 0;font-size:13.5px;font-weight:700}.net-num-more a{text-decoration:none}.net-num-more a:hover{text-decoration:underline}
.net-num a{display:flex;flex-direction:column;gap:1px;padding:10px 12px;border-radius:12px;border:1px solid var(--border,rgba(255,255,255,.08));background:var(--bg-primary,#0a0f1c);color:inherit;text-decoration:none;height:100%}
.net-num a:hover,.net-num a:focus-visible{border-color:var(--accent,#3b82f6);outline:0}
.net-num b{font-size:24px;font-weight:800;letter-spacing:-.5px;line-height:1.15;color:var(--text-primary,#e6edf7)}
.net-num span{font-size:12.5px;color:var(--text-secondary,#a8b3c4);line-height:1.35}.net-num small{display:block;color:var(--text-muted,#7d8aa0);font-size:12px}
/* A wide window reads all the questions and answers at once; a narrow window has the same words in native
   disclosures. Only one representation is in the rendered/accessibility tree, including without scripts. The
   phone's copy has the hidden attribute in the markup, so the text version of the page (/index.md) has every question once. */
.faq-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr));margin:4px 0 0}
.faq-grid--phone{display:none}
.faq-item{padding:16px 18px;border-radius:16px;border:1px solid var(--border,rgba(255,255,255,.08));background:var(--bg-secondary,#101828)}
.faq-item h3,.faq-item dt{font-size:15.5px;font-weight:700;margin:0;line-height:1.35}
.faq-item p{margin:0;color:var(--text-secondary,#a8b3c4);font-size:14px;line-height:1.55}
/* Columns, not rows: an answer of three lines beside one of eleven leaves no hole, each card ends where its text ends. */
.faq-grid--wide{display:block;columns:3 300px;column-gap:12px}.faq-grid--wide>.faq-item{break-inside:avoid;margin:0 0 12px}.faq-grid--wide dt{margin:0 0 6px}
.faq-item dd{margin:0}
@media (max-width:600px){
.faq-grid--wide{display:none}.faq-grid--phone,.faq-grid--phone[hidden]{display:grid!important;grid-template-columns:minmax(0,1fr);align-items:start}
.faq-grid--phone>.faq-item{padding:0}
.faq-item>summary{box-sizing:border-box;width:100%;padding:16px 18px;gap:10px}
.faq-item>summary h3{flex:1;min-width:0;overflow-wrap:anywhere}
.faq-chevron{flex:none;width:20px;height:20px;color:var(--ovk-muted,var(--text-secondary,#a8b3c4));transition:transform var(--ov-dur-3,.34s) var(--ov-ease-spring,cubic-bezier(.2,.9,.25,1.2))}
.faq-item[open]>summary{padding-bottom:8px}
.faq-item[open]>summary>.faq-chevron{transform:rotate(90deg);color:var(--ovk-accent,var(--accent,#3b82f6))}
.faq-grid--phone>.faq-item>p{padding:0 18px 16px}
.faq-item>summary:focus-visible{outline:2px solid var(--ovk-accent,var(--accent,#3b82f6));outline-offset:-2px;border-radius:16px}
@supports selector(:has(*)){.faq-item:has(>summary:focus-visible){outline:2px solid var(--ovk-accent,var(--accent,#3b82f6));outline-offset:-2px}.faq-item:has(>summary:focus-visible)>summary{outline:none}}
html[data-ov-motion=off] .faq-chevron{transition:none}
html[data-ov-motion=reduced] .faq-chevron{transition-duration:.15s}
@media (prefers-reduced-motion:reduce){html:not([data-ov-motion=on]) .faq-chevron{transition:none}}
@media (forced-colors:active){.faq-chevron,.faq-item[open]>summary>.faq-chevron{color:CanvasText;forced-color-adjust:none}}
}
${icons.CSS}
/* Touch targets on phones (fleet audit, 2026-10-29): touch pointers only. */
@media (pointer: coarse) {
  .home-chips>li>a { min-height: 44px; }
  .now-more { position: relative; }
  .now-more::after { content: ''; position: absolute; left: 0; right: 0; top: -14px; bottom: -14px; }
  .home-more a:only-child { position: relative; display: inline-block; }
  .home-more a:only-child::after { content: ''; position: absolute; left: 0; right: 0; top: -14px; bottom: -14px; }
}
`;

// The sites section's heading; the JSON-LD ItemList of the same sites carries it as its name, so the
// structured data names something a visitor can see (browser check, WS-Q task 3).
const sitesHeading = () => `${inWords(SITE_COUNT)} sites, one front door`;
/** A tagline as the start of a sentence: a period only when it does not already end one ("What should we eat?"). */
const asSentence = (t) => (/[.!?…]$/.test(String(t).trim()) ? String(t).trim() : `${String(t).trim()}.`);

// Markup inside a kit section after its grid (the kit closes the section itself); an empty section stays empty.
const inside = (section, extra) => (section && extra ? section.replace(/<\/section>$/, () => `${extra}</section>`) : section);
const chips = (list, cls = '') => (list.length ? `<ul class="home-chips${cls ? ` ${cls}` : ''}">${list.map(([href, title, ic, name]) => `<li><a href="${esc(href)}" title="${esc(title)}">${icon(ic, 22)}${esc(name)}</a></li>`).join('')}</ul>` : '');

// The questions on the page, which its FAQPage JSON-LD repeats word for word: the network's own (its Contracts site
// block, the same answers OpenVibe.Help shows) after the few that only the front door answers.
const FRONT_FAQ = [
    { q: 'Do I need an account to use OpenVibe?', a: 'No. Watching streams, the tools, pastes, the wiki and the blog all work without one. An account keeps what should last: your history, themes, VODs and notifications.' },
    { q: 'Is OpenVibe open source?', a: 'Yes. Every OpenVibe service is open source under the OpenVibers organization on GitHub, so anyone can read exactly what it does, check it and help improve it.' },
    // 12-12 (the owner: "make sure we're clear, transparent … we are the good guys"): the two questions a stream's chat
    // asked, answered where everyone starts (and in the page's FAQPage data). The long answer is How OpenVibe works.
    { q: 'Does OpenVibe use my computer or my internet connection?', a: 'Not when you visit. A page works like any website: it plays video and runs in your tab, and it never computes for anyone else or passes anyone\'s traffic through your connection. Sharing a computer is only possible with OpenVibe Link, a separate app you install yourself, and each kind of sharing is off until you switch it on. How OpenVibe works (openvibe.network/how-it-works) says what each one shares.' },
    { q: 'Who runs and pays for OpenVibe?', a: 'It is an independent, community-oriented open-source project. It began as one developer\'s passion project and is still paid for out of pocket, built for the people who use it rather than for growth. The plan is for it to become both a small company (an LLC) and a nonprofit, charitable side. We do not sell or rent personal information, and we do not run advertising trackers.' },
    { q: 'Can I build an app on OpenVibe?', a: 'Yes. OpenVibe.Services gives you projects, apps, keys and the API docs of every service, and your users sign in with their OpenVibe account through OAuth 2.0 or FedCM.' },
];
function faqPairs() {
    const m = contracts.services.get('network');
    const own = ((m && m.site && m.site.faq) || []).filter((f) => f && f.question && f.answer).map((f) => ({ q: f.question, a: f.answer }));
    const seen = new Set();
    return [FRONT_FAQ[0], ...own, ...FRONT_FAQ.slice(1)].filter((p) => !seen.has(p.q) && seen.add(p.q));
}

// Below the static hero (public/index.html: the intent picker and the constellation), every section is the shared
// showcase kit, as on the other flagship homes (plan T11, D93); the data and every link are the ones this page had.
function body(catalog, act) {
    const byId = new Map(catalog.tools.map((t) => [t.id, t]));
    const popular = POPULAR.map((id) => byId.get(id)).filter(Boolean);
    const fams = catalog.families.filter((f) => f.url);
    const count = (f) => f.count || catalog.tools.filter((t) => t.family === f.id).length;
    // The service map: every open place under the launcher's groups (server/frame/sites.js GROUPS), so the cards read
    // as the same eight groups, in the same order, as the menu. Pics and Download are list entries beside Video;
    // Media, Homes and Bench are merged sections and have no tile. /sites has the long descriptions.
    const groups = GROUPS.map((g) => ({
        name: g.name,
        items: OPEN.filter((site) => groupOf(site.id) === g.id).map((site) => ({ icon: `ov:${site.icon}`, name: siteName(site), text: `${siteName(site)}: ${site.tagline || site.what}`, href: `https://${site.host}/` })),
    })).filter((g) => g.items.length);
    const sites = showcase.apps({
        id: 'network', title: sitesHeading(),
        lede: 'Stream, chat, build, share, play, write and store. Everything is open to visitors; signing in once carries your name, theme and notifications to all of it.',
        groups, more: { href: '/sites', label: `All ${SITE_COUNT} sites, grouped by what you came to do` },
    });
    // Keep the faded teaser decorative. Only the first two groups and an opened disclosure contain site links.
    const foldSites = (html) => {
        const heads = [...html.matchAll(/<h3 class="sc-apps-group">/g)].map((m) => m.index);
        const end = html.indexOf('<p class="sc-apps-more">');
        if (heads.length < 3 || end < heads[2]) return html;
        const peek = groups.slice(2, 3).map((g) => {
            const tiles = g.items.slice(0, 4).map((it) => `<li><svg viewBox="0 0 48 48" ${pictureSize.attrs(36)}><use href="#ovi-${esc(ovIcons.resolve(it.icon.slice(3)))}"/></svg><b>${esc(it.name)}</b></li>`).join('');
            return `<div class="sc-apps-group">${esc(g.name)}</div><ul class="sc-apps sc-apps--c4">${tiles}</ul>`;
        }).join('');
        return `${html.slice(0, heads[2])}<div class="home-fade home-fold-sites"><details class="home-fade-disclosure"><summary class="home-fade-btn"><span class="hf-more">Show all ${heads.length} neighbourhoods</span><span class="hf-less">Show less</span></summary><div class="home-fade-body">${html.slice(heads[2], end)}</div></details><div class="home-fade-preview" aria-hidden="true" inert>${peek}</div></div>${html.slice(end)}`;
    };
    const families = inside(showcase.features({
        id: 'tools-families', title: catalog.tools.length ? `${catalog.tools.length} tools that just open` : 'Tools that just open',
        lede: 'No installs and no sign-up wall. Every tool has its own short address, so yt.openvibe.tools or dns.openvibe.tools takes you straight there.',
        items: fams.length ? fams.map((f) => ({ icon: `ov:${f.icon}`, title: f.name, text: `${count(f)} ${count(f) === 1 ? 'tool' : 'tools'} · ${f.tagline || ''}`, href: f.path ? `https://openvibe.tools${f.path}` : f.url }))
            : [{ icon: 'ov:tools', title: 'OpenVibe.Tools', text: 'Converters, downloaders, PDF and image tools, developer utilities and network diagnostics.', href: 'https://openvibe.tools/' }],
    }), '');
    const tools = `<section class="sc-sec" id="tools" aria-labelledby="h-tools"><h2 id="h-tools" class="ovk-titled">${sectionIcon('grid')}${esc(catalog.tools.length ? `${catalog.tools.length} tools that just open` : 'Tools that just open')}</h2><p class="sc-lede">No installs and no sign-up wall. Every tool has its own short address, so yt.openvibe.tools or dns.openvibe.tools takes you straight there.</p>${chips(popular.map((t) => [t.url, t.tagline || '', t.icon, t.name]))}
${fams.length ? `<details class="home-fold"><summary>Every kind of tool<span>${esc(fams.length)} families</span></summary>${families.replace(/<h2[^>]*>[\s\S]*?<\/h2>/, '').replace(/<p class="sc-lede">[\s\S]*?<\/p>/, '')}</details>` : ''}<p class="home-more"><a href="https://openvibe.tools/">Browse every tool at openvibe.tools ${arrowRight}</a> · <a href="https://yt.openvibe.tools/">yt.openvibe.tools</a> · <a href="https://dns.openvibe.tools/">dns.openvibe.tools</a></p></section>`;
    // What signing in adds: one list, a line each (cards made it two screens on a phone).
    // Each row draws its glyph by its own name (live, tools, …): icon() is the shared icons' resolver, which reads
    // "ov:live" as the OpenVibe V, so the six rows all wore the same V (plan new 148). The kit's own icon() takes ov:.
    const account = `<section class="sc-sec" id="account" aria-labelledby="h-account"><h2 id="h-account" class="ovk-titled">${sectionIcon('members')}What signing in adds</h2><p class="sc-lede">You can use almost everything without an account. An account is for the things that need to remember you, and it works on every OpenVibe site the moment you arrive.</p>
<ul class="home-rows">${ACCOUNT.map(([ic, title, text, href]) => `<li><a href="${esc(href)}">${icon(ic, 22)}<span><b>${esc(title)}</b><small>${esc(text)}</small></span></a></li>`).join('')}</ul></section>`;
    // The sites still to open stay a quiet row of chips, not cards: they are addresses, not places to go yet.
    const soon = SOON.length ? `<section class="sc-sec" id="soon" aria-labelledby="h-soon"><h2 id="h-soon" class="ovk-titled">${sectionIcon('grid')}Opening next</h2><p class="sc-lede">${esc(inWords(SOON.length))} more addresses are staked out. Each one opens when it is good enough to use daily, and your account will already work there.</p>
${chips(SOON.map((site) => [`https://${site.host}/`, site.tagline, site.icon, siteName(site)]), 'soon')}</section>` : '';
    const devCards = inside(showcase.features({
        id: 'developers', title: 'For developers and crawlers',
        lede: 'OpenVibe is open source and community-run. Everything public is meant to be read by machines too.',
        items: [
            { icon: 'ov:code', title: 'Build on OpenVibe', text: 'Sign in with OpenVibe (OAuth 2.0 and FedCM), the API, SDK and webhooks: all on OpenVibe.Services.', href: 'https://openvibe.services/' },
            { icon: 'ov:tools', title: 'Tool catalog', text: 'Every tool with its description, keywords and addresses as JSON.', href: 'https://openvibe.tools/api/catalog.json' },
            { icon: 'ov:blog', title: 'llms.txt', text: 'A plain-text map of the network for AI assistants, with the full text beside it.', href: '/llms.txt' },
            // The Design "branch" glyph, drawn on the server: a Font Awesome name drew an empty tile, since no icon font
            // loads on this page (plan new 148).
            { icon: 'ov:branch', title: 'Source on GitHub', text: 'Every OpenVibe service is open source under the OpenVibers organization.', href: 'https://github.com/OpenVibers' },
        ],
    }), '<p class="home-more">Machine-readable: <a href="/llms.txt">/llms.txt</a> · <a href="/llms-full.txt">/llms-full.txt</a> · <a href="https://openvibe.tools/llms.txt">openvibe.tools/llms.txt</a> · <a href="/agents">For AI agents</a></p>');
    const dev = `<section class="sc-sec home-dev" id="developers" aria-label="For developers"><details class="home-fold"><summary>For developers and crawlers<span>API, SDK, llms.txt, source</span></summary>${devCards.replace(/^<section[^>]*>/, '<div>').replace(/<\/section>$/, '</div>')}</details></section>`;
    const questions = faqPairs();
    const faq = `<section class="sc-sec" id="faq" aria-labelledby="h-faq"><h2 id="h-faq" class="ovk-titled">${sectionIcon('help')}Questions people ask</h2><p class="sc-lede">The short answers. Every OpenVibe site has its own page of answers on OpenVibe.Help.</p>
<svg style="position:absolute;width:0;height:0" aria-hidden="true">${FAQ_SYMBOLS}</svg><div class="faq-grid faq-grid--phone" hidden>${questions.map((p, i) => `<details class="faq-item"${i === 0 ? ' open' : ''}><summary><h3 class="ovk-titled"><svg class="ovk-i ovk-heading-icon" aria-hidden="true"><use href="#faq-q"/></svg>${esc(p.q)}</h3><svg class="ovk-i faq-chevron" aria-hidden="true"><use href="#faq-c"/></svg></summary><p>${esc(p.a)}</p></details>`).join('')}</div>
<dl class="faq-grid faq-grid--wide">${questions.map((p) => `<div class="faq-item"><dt>${esc(p.q)}</dt><dd><p>${esc(p.a)}</p></dd></div>`).join('')}</dl><p class="home-more"><a href="https://openvibe.help/sites/openvibe.network">More answers about your account on OpenVibe.Help ${arrowRight}</a></p></section>`;
    return `<style>${CSS}</style>
${rightNow(act)}
${popularNow()}
${foldSites(sites).replace(/^(<section [^>]*?id="network")/, '$1 data-ov-fold="network"')}
${moreParts([['tools', 'Tools', tools], ['account', 'Your account', account], ['soon', 'Opening next', soon], ['faq', 'Questions', faq], ['developers', 'Developers', dev]])}`;
}

// What an AI reader is told the page is (openvibe-shared/seo pageSummary): the meta, a WebPage JSON-LD tag and a
// noscript facts block. Only what is true right now: the open sites and the catalog's own count and date.
function summaryOf(catalog) {
    return seo.pageSummary({
        title: 'OpenVibe.Network',
        summary: `One account for ${SITE_COUNT} open sites (this front door, ${OPEN.map((site) => SHORT(site).toLowerCase()).join(', ')}), free, open source and community run.`,
        url: 'https://openvibe.network/',
        facts: [['Open sites', SITE_COUNT], ['Opening next', SOON.length], ...(catalog.tools.length ? [['Online tools', catalog.tools.length]] : [])],
        updated: catalog.tools.length ? String(catalog.updated).slice(0, 10) : undefined,
    });
}

// What is far below the first screen is drawn when the reader gets near it (openvibe-shared ov-fold-first.js, its
// docs/fold.md). 12-29, openvibe.network at 390 px with the processor 4x slower: 3.8 s of style work in the first 8 s,
// 1.1 s of it the belt of sites two screens down, 0.4 s the sections under the hero. The belt and those sections are
// blocks (data-ov-fold) of the page's root (public/index.html); the HTML stays whole for crawlers and readers without
// scripts, and what is on the first screen opens before it is painted. A Shared without the part folds nothing.
const FOLD_FIRST = (() => { try { require.resolve('openvibe-shared/ov-fold-first'); return require('openvibe-shared/serve').url('ov-fold-first.js'); } catch { return ''; } })();

// The page's own footer column, printed by the server as public/index.html's OpenVibeFooter.init draws it: since
// openvibe-shared 4.583.0 the full footer is a block of the shared fold, so until the reader comes near it the printed
// links are the ones that stand (a phone's first screen never got Developer docs or llms.txt otherwise).
const FOOTER_LINKS = [{ heading: 'OpenVibe.Network', items: [{ name: 'My account', url: '/my' }, { name: 'History', url: '/my#history' }, { name: 'Themes', url: '/themes' }, { name: 'Linked services', url: '/my#linked' }, { name: 'Sign in', url: '/login' }, { name: 'Developer docs', url: 'https://openvibe.services/docs' }, { name: 'llms.txt', url: '/llms.txt' }] }];

let pageCache = { key: '', html: '', etag: '' };
// releaseId: the served release (server/index.js release.release), the boost marker; it keys the cache so a deploy changes the ETag.
/**
 * The Organization's sameAs (SEO-27): its profiles, then every open site, so the entity search engines build for
 * OpenVibe names all of them. The shell's static list named 15 of 55; this follows frame/sites as the home does.
 */
const SAME_AS = [...new Set(['https://github.com/OpenVibers', 'https://discord.gg/M6MuRUaeJj', ...OPEN.map((site) => `https://${site.host}`)])];
function withSameAs(html) {
    return html.replace(/("@id":"https:\/\/openvibe\.network\/#org"[^]*?"sameAs":)\[[^\]]*\]/, (_, head) => `${head}${JSON.stringify(SAME_AS)}`);
}

function render({ releaseId = '', paymentsOpen = false } = {}) {
    const { catalog } = toolsCatalog.peek();
    const act = activity.peek();
    const popular = homePopular.peek();
    const stat = fs.statSync(SHELL);
    const key = `${stat.mtimeMs}:${catalog.updated}:${catalog.tools.length}:${act.version}:${popular.source}:${popular.generated_at || ''}:${(popular.items || []).map((i) => i.id).join(',')}:${releaseId}:${activity.liveNow(act)}:${paymentsOpen}`;
    if (pageCache.key === key) return pageCache;
    // The network as one entity (SEO-31): a WebSite whose sitelinks search is the network's own search service, so a
    // search box in a Google result searches OpenVibe rather than the wider web. The description is true of today.
    const ld = seo.jsonLdTag(seo.jsonLd.website({
        name: 'OpenVibe.Network',
        url: 'https://openvibe.network/',
        description: 'One free account for 50+ open apps: free live streaming without OBS, free chat rooms, video hosting and tools. Open source and free to use.',
        searchUrl: 'https://search.openvibe.network/?q={q}',
    })) + seo.jsonLdTag(seo.jsonLd.itemList(sitesHeading(), OPEN.map((site) => ({ name: siteName(site), url: `https://${site.host}/`, description: site.what })))) + seo.jsonLdTag(seo.jsonLd.faq(faqPairs()));
    const card = social.url('network', 'https://openvibe.network/shared') || 'https://openvibe.network/assets/logo-512.png';
    const summary = summaryOf(catalog);
    // CSS already starts with the identical APP_CSS on this Shared pin. Keep
    // its last cascade position without duplicating that block in every page.
    const appCss = ovIcons.APP_CSS || '', fullCss = ovIcons.CSS || '';
    const iconCss = (appCss && fullCss.startsWith(appCss) ? fullCss.slice(appCss.length) : fullCss) + appCss;
    const html = withSameAs(lookBoot.apply(fs.readFileSync(SHELL, 'utf8'), { iconSizes: false })).replace('<div id="navbar-mount"></div>', require('openvibe-shared/frame').serverNav({ name: 'OpenVibe.Network', service: 'network', home: '/', links: pageLinks.NETWORK }) + summary.body).replace('<h1>Go live, chat, play<br><span class="grad">and get things done.</span></h1>', () => heroWords()).replace('<!--OV:HOME-->', body(catalog, act)).replace('<!--OV:INTENTS-->', intents(catalog, act.popularity, paymentsOpen)).replace('<!--OV:CONSTELLATION-->', () => heroShowcase(act) + numbers(catalog, act)).replace('<!--OV:BELT-->', () => belt()).replace('<!--OV:REST-->', () => `<script id="home-rest-script">${REST_SCRIPT}</script>`).replaceAll('__OV_CARD__', card).replace('<!--OV:SITES-->', String(SITE_COUNT)).replace('<!--OV:COUNT-->', catalog.tools.length ? String(catalog.tools.length) : 'free').replace('<div id="ov-footer"></div>', require('openvibe-shared/footer').ssr({ service: 'network', variant: 'full', links: FOOTER_LINKS })).replace('</head>', () => `${ld}\n<style>${iconCss}</style>\n<link rel="stylesheet" href="${require('openvibe-shared/serve').url('kit.css')}"><script src="${require('openvibe-shared/serve').url('kit-web.js')}" defer></script>\n${FOLD_FIRST ? `<script src="${FOLD_FIRST}"></script>\n` : ''}${summary.head}\n${boost.meta(releaseId)}\n</head>`);
    pageCache = { key, html, etag: '"' + crypto.createHash('sha1').update(html).digest('base64url').slice(0, 20) + '"' };
    return pageCache;
}

async function sendHome(req, res, { releaseId = '', paymentsOpen = async () => false } = {}) {
    toolsCatalog.getCatalog().catch(() => {});     // refresh in the background; this response uses what is known now
    const page = render({ releaseId, paymentsOpen: await paymentsOpen() });
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', cache.htmlHeaders({ maxAge: 120 }));
    res.set('ETag', page.etag);
    if (req.headers['if-none-match'] === page.etag) return res.status(304).end();
    res.send(page.html);
}

// What OpenVibe is, said so an AI cannot mistake it (the owner, 2026-10-28: Google's AI Overview for "whois openvibe"
// described an unrelated "Openvibe" mobile app): the network, what is on it, and what it is not.
const llmsSummary = () => `OpenVibe (openvibe.network, made by OpenVibers) is an open source, community-run network of websites that share one free account: ${OPEN.map((site) => site.name.toLowerCase()).join(', ')}. It is not the Openvibe mobile social-media aggregator app, which is unrelated.`;

// The person's own account ID (the canonical usr_… subject id): what apps and robots ask for.
// GET /api/auth/me answers it for the signed-in person; a person reads it on their account page (/my).
const ACCOUNT_ID_LINK = {
    title: 'Your account ID: GET /api/auth/me returns user.subject_id',
    url: 'https://openvibe.network/api/auth/me',
    note: 'the caller\'s own usr_… id: the account id apps and robots ask for. A person sees their own on their account page (openvibe.network/my); nobody else can read it',
};
const ACCOUNT_ID_TEXT = 'GET /api/auth/me with a person\'s token answers { user: { subject_id: "usr_…" } }. That usr_… value is the person\'s OpenVibe account ID: what apps and robots ask for when they ask for someone\'s OpenVibe account ID. A person sees their own on their account page (https://openvibe.network/my); nobody else can read it.';
// A path with a variable is a route to call, not a page to fetch: it is written as code in llms.txt, never as a
// Markdown link, so an agent (or a checker doing a GET) does not ask for the literal @handle address.
const API_ROUTE_TEXT = 'API routes with a variable in the path are code, not pages to fetch: `GET /api/v1/people/@handle/page` is the signed-out profile at https://openvibe.network/@handle, including its public OpenVibe places. The composer\'s model sheet is `GET /api/frame/choices?task=chat|agent|code|image|research`; a question is `POST /api/frame/ask`, and its AG-UI answer streams at `GET /api/v1/runs/<id>/events` (Last-Event-ID resumes). The composer\'s `/` menu is `GET /api/frame/commands?site=<host>&q=` (the site\'s own, the network\'s /ask, /do, /remind and /timer, and a signed-in person\'s saved commands) and its `@` menu is `GET /api/frame/mentions?q=&site=` (public people first, then the person\'s agents and OpenVibe places, at most eight).';

// The curl + jq recipes and agent links for /llms.txt and /llms-full.txt (plan-seo-agents section 2, command line).
function commandLineBlock() {
    return [
        '## Command line', '',
        'Public numbers and Markdown with curl and jq:', '',
        '```sh',
        `curl -fsS "https://openvibe.network/api/v1/stats?days=7" | jq '{window_days, accounts: .totals.accounts, sites: (.sites | length)}'`,
        `curl -fsS "https://openvibe.network/api/v1/stats/pageviews.csv?days=7" | head -3`,
        `curl -fsS -H "Accept: text/markdown" "https://openvibe.network/stats" | head -20`,
        `curl -fsS "https://openvibe.network/llms.txt" | grep -A 20 '^## Command line'`,
        '```', '',
        'Agent descriptor: https://openvibe.network/.well-known/agent.json',
        'MCP servers: https://openvibe.network/.well-known/mcp.json',
        'MCP server: https://openvibe.services/mcp',
        'OpenAPI: https://openvibe.services/docs/api/network.json',
        'Agent front door: https://openvibe.network/agents',
        'The whole network for agents: https://openvibe.network/llms.txt',
        '', '',
    ].join('\n');
}

function llmsTxt() {
    const { catalog } = toolsCatalog.peek();
    const txt = seo.llmsTxt({ name: 'OpenVibe Network', summary: llmsSummary(), details: API_ROUTE_TEXT, markdown: true, base: 'https://openvibe.network',
        sections: [
            { title: 'Sites', links: OPEN.map((site) => ({ title: siteName(site), url: `https://${site.host}/`, note: site.what })) },
            // A person's account ID: the endpoint an agent needs when it works for someone.
            { title: 'Your account ID', links: [ACCOUNT_ID_LINK] },
            // Link, on its own front door: the piece the network is built around, with its own map.
            { title: 'Link', links: [
                { title: 'OpenVibe Link: your machines, connected', url: 'https://openvibe.link/',
                    note: 'one program on your computer, server, phone or robot: run your agents and code on it, offer your models or GPU to the network and earn credits, drive robots, and keep your memory read-only' },
                { title: 'Install Link', url: 'https://openvibe.link/install',
                    note: 'the installer of the latest release, as a script to run: curl -fsSL https://openvibe.link/install | sh' },
            ] },
            // The front door for agents (12-17, M19): every site, the network MCP tools, tested recipes.
            { title: 'For AI agents', links: [
                { title: 'OpenVibe for AI agents', url: 'https://openvibe.network/agents',
                    note: 'every open site grouped as the crawl files group them, what each answers to (agent.json, MCP server), whether it answered just now, the network\'s MCP tools live from openvibe.services, and five recipes with the exact calls (live-now and chat summary, Tools search and run, wiki Markdown twins, a labelled Community post, a follow)' },
            ] },
            // The JSON an agent came for is a main section, not something to skip (AGT-5 review).
            { title: 'Machine-readable', links: [
                { title: 'Open stats (JSON): every site\'s numbers', url: 'https://openvibe.network/api/v1/stats' },
                { title: 'Trust signals (developer docs)', url: 'https://openvibe.network/docs/trust-signals', note: 'privacy-limited account and anon trust signals, API examples and fields' },
                { title: 'The composer\'s Frame (developer docs)', url: 'https://openvibe.network/docs/frame', note: 'GET /api/frame/choices for the model sheet (Exchange prices, speed and pages), POST /api/frame/ask for an answer with citations streamed as AG-UI on GET /api/v1/runs/:id/events, GET /api/frame/commands for the / menu and GET /api/frame/mentions for the @ menu' },
                { title: 'OpenVibe Connect MCP', url: 'https://connect.openvibe.network/mcp', note: 'includes network.person_page.read and network.my_trust.read' },
                { title: 'Tool catalog (JSON)', url: 'https://openvibe.tools/api/catalog.json' },
                { title: 'Tool domains (JSON)', url: 'https://openvibe.network/api/domains' },
            ] },
            // The Locker key directory (design 2026-11-06): the public keys of a person, and what Network
            // holds of a locker. The curl is here, so an agent can look a person's public key up.
            { title: 'Locker keys', links: [
                { title: 'Locker keys: a person\'s public keys and fingerprint', url: 'https://github.com/OpenVibers/OpenVibe.Network/blob/main/README.md#locker-keys',
                    note: 'Network holds the public keys, a self-signature and the wrapped private keys, and can never read a private key. Changing the keys needs a signature from the key the person has now. Look one up with: curl -s -H "Authorization: Bearer $TOKEN" https://openvibe.network/api/v1/people/@maticus/keys' },
                { title: 'The Locker library and the envelope format (openvibe-sdk/locker)', url: 'https://github.com/OpenVibers/OpenVibe.SDK/blob/main/docs/locker.md',
                    note: 'how a locked item is sealed and opened, the three locks, and what a service may do with an envelope it cannot read' },
            ] },
        ],
        optional: [
            ...catalog.families.filter(f => f.url).map(f => ({ title: f.name, url: f.path ? 'https://openvibe.tools' + f.path : f.url, note: f.tagline })),
            { title: 'Tools llms.txt', url: 'https://openvibe.tools/llms.txt' },
            { title: 'Network sitemap directory', url: 'https://openvibe.network/sitemap-index.xml', note: 'every OpenVibe site\'s leaf sitemaps as one directory (snapshot verified 2026-12-17); each site submits its own sitemap' },
        ].filter((l) => l.url) });
    const block = commandLineBlock();
    const optionalAt = txt.indexOf('\n## Optional\n');
    return optionalAt >= 0 ? txt.slice(0, optionalAt + 1) + block + txt.slice(optionalAt + 1) : txt + '\n' + block;
}

// /llms-full.txt: the public pages the sitemap lists (server/seo/routes.js PAGES), each with its text.
const LLMS_PAGE_TEXT = {
    '/': () => ['One OpenVibe account signs you in on every site:', ...OPEN.map((site) => `- ${siteName(site)} (https://${site.host}/): ${site.what}`)].join('\n'),
    '/updates': () => "Every change deployed to the OpenVibe network, newest first: each site's commits as they ship, and the Patch notes posts that gather them.",
    '/stats': () => "Open stats: page views, people, streams, OpenCoins and how fast each service answers, for every OpenVibe site, public and reusable as JSON (https://openvibe.network/api/v1/stats) or CSV. Counts only, never about a person.",
    '/ai': () => "What AI did for OpenVibe's sites in the last 24 completed hours, as counts: one number for everything, a bar for each hour, and each site's work in plain words (streams watched and summed up, talk written up for The Rundown, pages read for search, prices explained, places written about, changes sorted, replies in chat). No person, prompt or answer is in the counts, and what people ask AI for themselves is not counted. One to four of a thing is 'a few'.",
    '/sites': () => require('../sites/page').llmsText(),
    '/glossary': () => 'The OpenVibe glossary: every site, feature, page, tool and wiki concept the network links to, each with its one-line purpose and its OpenVibe page.',
    '/agents': () => 'OpenVibe for AI agents: every open site grouped, what each is for and whether it answered, its MCP server where it has one, the network\'s MCP tools, and five tested recipes with the exact calls (live streams and chat summaries, Tools search and run, wiki Markdown twins, a labelled Community post, following a streamer).',
    '/how-it-works': () => 'What OpenVibe is, what a page does on your device, where it runs, and what can be shared, only if you choose to.',
    '/bot': () => 'OpenVibeBot, OpenVibe\'s crawler: its user agent, what it reads (sitemaps, feeds, schema.org JSON-LD), what it obeys (robots.txt for OpenVibeBot or OpenVibeSources, Crawl-delay, noindex, Retry-After), and how to block it, slow it or offer a feed instead. As JSON: https://openvibe.network/bot.json',
    '/terms': () => 'The rules for using OpenVibe.Network, in plain language.',
    '/privacy': () => 'What OpenVibe.Network collects, why, and the choices you have.',
    '/dmca': () => 'How to report copyright infringement on OpenVibe.Network, and how to respond to a report.',
};
const LLMS_PAGE_TITLE = { '/': 'OpenVibe.Network', '/updates': 'Updates', '/stats': 'Open stats', '/ai': 'AI at work', '/sites': 'All the sites', '/agents': 'For AI agents', '/glossary': 'Glossary', '/how-it-works': 'How OpenVibe works', '/bot': 'OpenVibeBot', '/terms': 'Terms of Service', '/privacy': 'Privacy Policy', '/dmca': 'DMCA' };
const LLMS_FULL_MAX_BYTES = 512 * 1024;

function llmsFullTxt({ baseUrl = 'https://openvibe.network', pageText = LLMS_PAGE_TEXT, maxBytes = LLMS_FULL_MAX_BYTES } = {}) {
    const block = commandLineBlock();
    // The Command line block is added after generation; seo.llmsFull appends the fixed Your account ID section when
    // every page fits, or a truncation notice when it skips pages, neither counted against maxBytes. Reserve the
    // Command line block plus the larger of those two trailing pieces from the full-text cap up front (UTF-8 bytes).
    const pages = require('../seo/routes').PAGES.filter((page) => pageText[page.path])
        .map((page) => ({ title: LLMS_PAGE_TITLE[page.path], url: page.path, text: pageText[page.path]() }));
    const notice = `\n(truncated: ${pages.length} more page${pages.length === 1 ? '' : 's'} at ${seo.absolute('/llms.txt', baseUrl)})\n`;
    const accountSection = `\n## Your account ID\n\n${seo.absolute(ACCOUNT_ID_LINK.url, baseUrl)}\n\n${ACCOUNT_ID_TEXT.trim()}\n`;
    const reserved = Buffer.byteLength(block) + Math.max(Buffer.byteLength(notice), Buffer.byteLength(accountSection));
    const full = seo.llmsFull({ site: 'OpenVibe Network', summary: llmsSummary(), base: baseUrl, maxBytes: Math.max(0, maxBytes - reserved),
        sections: [{ title: 'Pages', pages }, { title: 'Your account ID', url: ACCOUNT_ID_LINK.url, body: ACCOUNT_ID_TEXT }] });
    const first = full.indexOf('\n## ');
    return first >= 0 ? full.slice(0, first + 1) + block + full.slice(first + 1) : block + full;
}

module.exports = { FOLD_FIRST, SAME_AS, withSameAs, sendHome, render, llmsTxt, llmsFullTxt, commandLineBlock, LLMS_FULL_MAX_BYTES, INTENTS };
