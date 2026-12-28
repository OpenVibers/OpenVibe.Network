'use strict';

/**
 * A feed row as feed.item@1, and the page-level operations the feed API applies after reading it:
 * kind mapping, folding a run of the same kind, and the For you / Following ranking.
 *
 * The ranking is the owner's ask: live first, then what the person follows and opens, then
 * freshness and engagement, with anything older than seven days below the last week's items (the
 * same order Community's feed proved, 11-11). No field here is private: a row only reaches this
 * module after store.listItems() applied the visibility and test-account rules.
 */

const { schema, validate } = require('openvibe-contracts');
const achievementContract = require('./achievement-contract');
// Until the separately released Contracts pin declares this optional field, keep the old closed wire shape.
const groupTextField = schema('feed.item@1')?.properties?.group?.properties?.items?.items?.properties?.text;
const groupTextLimit = groupTextField?.type === 'string' && Number.isSafeInteger(groupTextField.maxLength)
    ? Math.max(0, Math.min(280, groupTextField.maxLength)) : 0;
const couponsRun = (kind, site) => kind === 'deal' && site === 'coupons';

const SITE_NAMES = {
    live: 'Live', 'media-hub': 'Video', media: 'Media', pics: 'Pics', video: 'Video', community: 'Community', blog: 'Blog',
    wiki: 'Wiki', quest: 'Quest', chat: 'Chat', tools: 'Tools', news: 'News', report: 'Report', today: 'Today',
    network: 'Network', space: 'Space', meme: 'Meme', games: 'Games', play: 'Games', work: 'Work', deals: 'Deals',
    rundown: 'Live', stream: 'Live', exchange: 'Exchange', blog2: 'Blog',
};

const clean = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const https = (u) => {
    try { const x = new URL(String(u)); return x.protocol === 'https:' ? x.href : (x.protocol === 'http:' ? x.href : null); } catch { return null; }
};

/** The site a row comes from, as an origin: a relative address in its text or picture is on that site, not on the
 *  page that shows the card (the menu on openvibe.link showed Community's "/p/x" as a broken link and picture). */
const ORIGINS = { community: 'https://openvibe.community', 'media-hub': 'https://openvibe.video', rundown: 'https://openvibe.live', stream: 'https://openvibe.live' };
const originOf = (site) => ORIGINS[site] || (/^[a-z][a-z0-9-]{0,30}$/.test(String(site || '')) ? `https://openvibe.${site}` : null);
const absolute = (u, site) => {
    const s = String(u || '').trim();
    if (!s) return null;
    try { const x = new URL(s, originOf(site) || undefined); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch { return null; }
};
const MD_IMAGE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const MD_LINK = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
/** Markdown a source left in a card's text, as plain words, and the first picture it named (11-12: the menu printed it). */
function plainText(text, site, { images = true } = {}) {
    const raw = String(text == null ? '' : text);
    let image = null;
    const noImages = raw.replace(MD_IMAGE, (m, alt, src) => {
        if (images && !image) image = absolute(src, site);
        return images ? ' ' : ` ${alt || ''} `;
    });
    const words = noImages.replace(MD_LINK, '$1').replace(/(^|\n)[ \t]*(?:#{1,6}|>)[ \t]*/g, '$1').replace(/\*{1,3}|`+|~~/g, '');
    return { text: words, image };
}

/** What a source row is, as a feed kind. An unknown type is a post, never dropped silently. */
function kindOf(service, type, row = {}) {
    const s = String(service || '');
    const t = String(type || '');
    if (s === 'live') {
        if (/^(episode|rundown)$/.test(t)) return 'rundown';
        if (/^(recording|vod|video)$/.test(t)) return 'video';
        if (/^(clip|moment)$/.test(t)) return 'clip';
        if (/^(stream|went_live|broadcast|live)$/.test(t)) return 'live';
    }
    if (s === 'media-hub' || s === 'media') return /picture|image|photo/.test(t) ? 'pic' : 'video';
    if (s === 'pics') return 'pic';
    if (s === 'games' || s === 'play') return 'game';
    if (s === 'quest') return 'quest';
    if (s === 'chat') return 'chat';
    if (s === 'today') return 'event';
    if (s === 'community') {
        if (t === 'poll') return 'poll';
        if (t === 'thread' || t === 'status' || t === 'post' || t === 'submission') return 'post';
        if (t === 'paste') return row.picture_url || row.kind === 'pic' || row.media_ratio ? 'pic' : 'paste';
        return 'post';
    }
    if (s === 'blog') return 'update';
    if (s === 'wiki') return 'wiki';
    if (s === 'news') return 'news';
    if (s === 'space') return 'space';
    if (s === 'work') return 'work';
    if (s === 'deals') return 'deal';
    if (s === 'report') return 'report';
    if (s === 'meme') return 'meme';
    if (s === 'network') {
        if (/member|join/.test(t)) return 'member';
        if (t === 'avatar') return 'avatar';
        if (t === 'banner') return 'banner';
        if (t === 'follow') return 'follow';
        if (t === 'site') return 'site';
    }
    if (s === 'rundown') return 'rundown';
    if (s === 'stream') return 'stream';
    return 'post';
}

/** What a card knows about a deal, kept beside the card and never in it: feed.item@1 has no price of its
 *  own, so the price belongs to the group item that lists the deal (group.items[].price / was / store). */
const DEAL_FACTS = new WeakMap();

/** The price of an offer, as the group item states it: both halves, or nothing. */
function dealFacts(row) {
    // A column left empty is unknown: Number(null) is 0, and a card must never say an unknown price or price before is 0.
    const num = (v) => (v == null || v === '' ? NaN : Number(v));
    const amount = num(row.price_amount);
    const currency = String(row.price_currency || '').trim().toUpperCase();
    const price = Number.isFinite(amount) && amount >= 0 && /^[A-Z]{3}$/.test(currency) ? { amount, currency } : null;
    // The price before is in the price's currency; without a price it compares with nothing.
    const was = price ? num(row.was_price) : NaN;
    const store = clean(row.store_name, 60) || null;
    if (!price && !store) return null;
    return { price, was: Number.isFinite(was) && was >= 0 ? was : null, store };
}

/** One group item: what the card says, plus what the offer costs when the source stated it. */
function groupItem(card) {
    const item = { id: card.id, url: card.url, title: card.title, media: card.media };
    if (groupTextLimit && couponsRun(card.kind, card.site) && card.text) item.text = clean(card.text, groupTextLimit);
    // feed.item@1 1.3.0 (Contracts 0.435.0; the owner, 11-15: "views … total views"): each item keeps its own views (the
    // one view store counted every row's card before the fold).
    const seen = card.counts && Number(card.counts.views);
    if (Number.isFinite(seen) && seen >= 0) item.views = Math.round(seen);
    const facts = DEAL_FACTS.get(card);
    if (facts) {
        if (facts.price) item.price = facts.price;
        if (facts.was != null) item.was = facts.was;
        if (facts.store) item.store = facts.store;
    }
    return item;
}

/** One row as a card. `actor` is the resolved person { name, avatar, handle, level, fx } when the row names one. */
const withViews = (cards) => { const v = groupViews(cards); return v == null ? {} : { views: v }; };
/** The views of a whole run: every folded card's own views added up (feed.item@1 1.3.0 group.views). */
function groupViews(cards) {
    let n = 0, any = false;
    for (const c of cards || []) { const v = c && c.counts && Number(c.counts.views); if (Number.isFinite(v) && v >= 0) { n += v; any = true; } }
    return any ? Math.round(n) : null;
}

function cardOf(row, actor = null) {
    const counts = row.counts && typeof row.counts === 'object' ? row.counts : {};
    const safe = {};
    // chats, chatters (12-12): an ended stream's chat, from Network's ended-stream analytics (feed/sources.js).
    for (const k of ['views', 'likes', 'comments', 'watchers', 'people', 'chats', 'chatters']) {
        const n = Number(counts[k]);
        if (Number.isSafeInteger(n) && n >= 0) safe[k] = n;
    }
    const ratio = Number(row.media_ratio);
    const length = Number(row.media_length);
    // Who did it (feed.item@1 1.1.0): the person the row names, with their username, their level
    // (null when they hide it from the leaderboard) and the name effect they wear. A row that names
    // only a person the feed does not know keeps that name alone.
    const handle = actor && /^[A-Za-z0-9_.-]{1,40}$/.test(String(actor.handle || '')) ? String(actor.handle) : null;
    const rawLevel = actor ? Number(actor.level) : NaN;
    // A person who hides their level sends null; a level outside the contract's range is left out.
    const level = !actor ? undefined
        : (actor.level === null ? null : (Number.isSafeInteger(rawLevel) && rawLevel >= 1 && rawLevel <= 1000 ? rawLevel : undefined));
    const fx = actor && /^name-fx-[a-z]{2,24}$/.test(String(actor.fx || '')) ? String(actor.fx) : null;
    const actorCard = actor
        ? {
            name: clean(actor.name, 80) || null,
            avatar: https(actor.avatar),
            ...(handle ? { handle } : {}),
            ...(level !== undefined ? { level } : {}),
            ...(fx ? { fx } : {}),
        }
        : (row.actor_name ? { name: clean(row.actor_name, 80) || null, avatar: null } : null);
    const card = {
        id: `f:${row.source_service}:${row.source_type}:${row.source_id}`,
        kind: row.kind,
        url: https(row.url) || String(row.url || ''),
        title: clean(row.title, 300),
        text: '',
        at: row.occurred_at ? new Date(row.occurred_at).toISOString() : null,
        site: String(row.site || row.source_service || ''),
        site_name: String(row.site_name || SITE_NAMES[row.site] || SITE_NAMES[row.source_service] || row.site || ''),
        actor: actorCard,
        subject: row.actor_subject || null,
        media: row.picture_url && https(row.picture_url)
            ? { thumb: https(row.picture_url), ...(row.preview_url && https(row.preview_url) ? { preview: https(row.preview_url) } : {}), ratio: Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9, ...(Number.isFinite(length) && length > 0 ? { length } : {}) }
            : null,
        counts: safe,
    };
    // Only once the pinned Contracts define the achievements field and feed.achievement@1 (achievement-contract.js).
    if (!achievementContract.cardsKnown) { /* the old wire shape */ } else if (Array.isArray(row.achievements) && row.achievements.length) card.achievements = row.achievements;
    else if ((row.source_service === 'games' && /^(level|achievement)$/.test(row.source_type)) || row.source_service === 'inventory') {
        const achievement = { id: clean(row.source_id, 120), kind: row.source_service === 'inventory' ? 'item' : row.source_type === 'level' ? 'level' : 'badge',
            title: clean(card.title, 200), url: card.url, image: card.media && /^https:/.test(card.media.thumb) ? card.media.thumb : null,
            rewards: row.text && row.text !== row.title ? [clean(row.text, 160)] : [] };
        if (validate('feed.achievement@1', achievement).valid) card.achievements = [achievement];
    }
    // The words as words: Markdown out, relative addresses on the source's own site, and no text that only repeats
    // the title (a shared post's body is "[its title](its link)"). A shared post's picture becomes the card's picture.
    // A Tips goal's description is plain words, never a markdown picture: keep it as text and never let a URL in it
    // become the card's image (distinct goals also share the creator's /goals link, so oneCardPerPage keeps them apart).
    const goalCard = /^f:[^:]+:goal:/.test(String(card.id || ''));
    // Rent listings are plain descriptions/city/region; a markdown string left in their text can never become
    // an implicit thumbnail (only an explicitly supplied picture_url/media is shown).
    const noImplicitMedia = goalCard || row.source_service === 'rent' || card.site === 'rent' || /^f:rent:/.test(String(card.id || ''));
    const plain = plainText(row.text, card.site, { images: !noImplicitMedia });
    card.text = clean(plain.text, 280);
    if (card.text && card.text.toLowerCase() === card.title.toLowerCase()) card.text = '';
    if (!/^https?:/.test(card.url) && card.url) card.url = absolute(card.url, card.site) || card.url;
    if (!card.media && plain.image && !noImplicitMedia) card.media = { thumb: plain.image, ratio: Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9 };
    // A Community paste's picture is served by Community (Media keeps it private to the paste): the small copy, never
    // Media's original address, which answers 404 to everyone else (the menu's broken picture, 11-12).
    if (row.source_service === 'community' && row.source_type === 'paste' && card.media && /^https:\/\/openvibe\.media\/o\//.test(card.media.thumb)) {
        card.media.thumb = `https://openvibe.community/p/${encodeURIComponent(String(row.source_id))}/screenshot?w=640`;
    }
    if (card.media && card.media.thumb && /^https:\/\/openvibe\.community\/p\/[^/]+\/screenshot$/.test(card.media.thumb)) card.media.thumb += '?w=640';
    if (row.starts_at) card.starts_at = new Date(row.starts_at).toISOString();
    if (row.label) card.label = row.label;
    // The menu labels AI output and system/aggregate rows; keep the old Pulse's promise that AI is never a person.
    if (!card.label && row.origin === 'ai') card.label = 'AI';
    else if (!card.label && row.origin === 'system' && !card.actor && !card.site_name) card.label = 'System';
    if (row.visibility === 'followers') card.visibility = 'followers';
    if (card.kind === 'live' || card.kind === 'stream') {
        card.live_now = row.kind === 'live' && row.live_now === true;
        if (!card.live_now) card.kind = 'stream';
        if (card.live_now) card.label = 'Live';
    }
    if (card.kind === 'report' && row.trend && typeof row.trend === 'object') {
        const direction = ['up', 'down', 'flat'].includes(row.trend.direction) ? row.trend.direction : null;
        if (direction) {
            card.trend = { direction };
            if (Number.isFinite(Number(row.trend.pct)) && Number(row.trend.pct) >= 0) card.trend.pct = Number(row.trend.pct);
            if (Number.isSafeInteger(Number(row.trend.previous)) && Number(row.trend.previous) >= 0) card.trend.previous = Number(row.trend.previous);
        }
    }
    // A report's moment and its side numbers (feed.item@1 1.2.0 `stat`): the reader's own clock says the time.
    if (card.kind === 'report' && row.stat && typeof row.stat === 'object') {
        const stat = {};
        const at = Date.parse(String(row.stat.at || ''));
        if (Number.isFinite(at)) stat.at = new Date(at).toISOString();
        const facts = (Array.isArray(row.stat.facts) ? row.stat.facts : [])
            .filter((x) => x && Number.isSafeInteger(Number(x.n)) && Number(x.n) >= 0 && clean(x.label, 40))
            .slice(0, 6).map((x) => ({ label: clean(x.label, 40), n: Number(x.n) }));
        if (facts.length) stat.facts = facts;
        if (Object.keys(stat).length) card.stat = stat;
    }
    // What the offer costs, kept beside the card: the price belongs to the group item that lists it.
    const facts = dealFacts(row);
    if (facts) DEAL_FACTS.set(card, facts);
    return card;
}

const BURST_MS = 15 * 60_000;
const BURST_WORD = { pic: ['photo', 'photos'], clip: ['clip', 'clips'], video: ['video', 'videos'], game: ['achievement', 'achievements'], quest: ['quest', 'quests'], avatar: ['picture change', 'picture changes'], banner: ['banner change', 'banner changes'], paste: ['paste', 'pastes'], space: ['space', 'spaces'] };
// A poll can deliver forty of the same kind at once with no person behind them (deals, news): one card.
const BULK_WORD = { deal: ['deal', 'deals'], news: ['story', 'stories'], event: ['event', 'events'] };
// Where a run of new things opens (plan §AB.46): the site's own list of them, not the first item's page.
const RUN_PAGE = { deals: 'https://openvibe.deals/new', coupons: 'https://openvibe.coupons/', news: 'https://openvibe.news/', today: 'https://openvibe.today/', work: 'https://openvibe.work/jobs' };
// A run of deals shows its first rows: the ones with a picture go first (plan §AB.43), the rest keep their order.
const withPicturesFirst = (cards) => [...cards.filter((c) => c.media && c.media.thumb), ...cards.filter((c) => !(c.media && c.media.thumb))];
// An hourly deal run shows a product title once, even when a shop offers each size separately.
// Pick pictures first; the run still counts every offer. Other kinds may have distinct links with the same title.
const distinctDealRows = (cards) => {
    const seen = new Set();
    return withPicturesFirst(cards).filter((c) => {
        const key = titleKey(c);
        if (!key) return true;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};
// What a person did, said the way the single card says it (2026-11-14, the owner: "'added' instead of like completed
// … is weird" under "krissy_sweet added 2 quests" / "finished a quest").
const BURST_SAY = {
    pic: (n) => `posted ${n} photos`, clip: (n) => `made ${n} clips`, video: (n) => `posted ${n} videos`,
    game: (n) => `earned ${n} achievements`, quest: (n) => `finished ${n} quests`, paste: (n) => `posted ${n} pastes`,
    space: (n) => `made ${n} spaces`, avatar: (n) => `changed their picture ${n} times`, banner: (n) => `changed their banner ${n} times`,
};

/** The id of one site's run of one bulk kind in one UTC hour ('2026-11-12T17'): the same on every page that reads it. */
const bulkId = (kind, site, hour) => `g:${kind}:${site}:${hour}`;

function titleKey(card) {
    return String(card.title || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Many of the same kind in a short time become one card: a person's ten recordings in one evening,
 * their four pictures in ten minutes. Work is grouped per UTC hour (the owner's ask: new jobs as one
 * grouped item per hour); Report is one card per day and is already one row.
 */
function foldCards(cards, now = Date.now()) {
    const groups = [];
    for (const card of cards) {
        if (card.achievements) { groups.push({ card, cards: [card] }); continue; }
        if (card.kind === 'work') {
            const hour = String(card.at || '').slice(0, 13);
            const prior = groups.find((g) => g.workHour === hour);
            if (prior) { prior.cards.push(card); continue; }
            groups.push({ workHour: hour, card, cards: [card] });
            continue;
        }
        const at = Date.parse(card.at || '');
        // A picture source may name only its author, not a subject (OpenVibe.Pics): group by that name too.
        const who = card.subject || (card.actor && card.actor.name) || null;
        const prior = BURST_WORD[card.kind] && who && Number.isFinite(at) && groups.find((g) => g.subject != null
            && g.subject === who && g.site === card.site && g.card.kind === card.kind && Math.abs(g.at - at) <= BURST_MS);
        if (prior) { prior.cards.push(card); continue; }
        // No person behind a run (a Deals poll, a News import): the same kind and site in the same hour is one card.
        const hour = String(card.at || '').slice(0, 13);
        const bulk = !who && BULK_WORD[card.kind] && hour && groups.find((g) => g.bulk && g.card.kind === card.kind && g.site === card.site && g.hour === hour);
        if (bulk) { bulk.cards.push(card); continue; }
        groups.push({ subject: who, at, site: card.site, card, cards: [card], bulk: !who && BULK_WORD[card.kind] ? true : undefined, hour });
    }
    return groups.map((g) => {
        if (g.workHour !== undefined) {
            if (g.cards.length < 2) return g.card;
            const sites = new Set(g.cards.map((c) => c.site_name).filter(Boolean));
            return {
                ...g.card,
                id: `g:work:${g.workHour}`,
                url: RUN_PAGE.work,
                title: `${g.cards.length} new jobs this hour`,
                text: clean(g.cards.map((c) => c.title).slice(0, 3).join(' · '), 280),
                group: { count: g.cards.length, items: g.cards.slice(0, 20).map(groupItem), ...withViews(g.cards) },
                counts: { ...g.card.counts, people: g.cards.length },
                site: g.card.site,
                site_name: sites.size === 1 ? [...sites][0] : g.card.site_name,
            };
        }
        if (g.bulk) {
            // One row stays itself (its own title) unless the API finds more of its hour; a run is one card per hour.
            const [one, many] = BULK_WORD[g.card.kind];
            const bulk = { kind: g.card.kind, site: g.site, hour: g.hour, one, many };
            const isCoupons = couponsRun(g.card.kind, g.site);
            // Distinct merchant offers may have exactly the same code and title. The store's canonical
            // service/type/source ID already identifies the offer; repeat deliveries are one offer.
            const seen = new Set();
            const cards = isCoupons ? g.cards.filter((c) => {
                if (seen.has(c.id)) return false;
                seen.add(c.id);
                return true;
            }) : g.cards;
            if (cards.length < 2) return { ...g.card, bulk };
            return {
                ...g.card,
                ...(isCoupons ? { text: '' } : {}),
                id: bulkId(g.card.kind, g.site, g.hour),
                bulk,
                ...(RUN_PAGE[g.site] ? { url: RUN_PAGE[g.site] } : {}),
                title: `${cards.length} new ${many} this hour`,
                media: null,   // each row shows its own picture
                group: { count: cards.length, items: (g.card.kind === 'deal' && !isCoupons ? distinctDealRows(cards) : cards).slice(0, 20).map(groupItem), ...withViews(cards) },
                counts: { ...g.card.counts, people: cards.length },
            };
        }
        if (g.cards.length < 2) return g.card;
        const [one, many] = BURST_WORD[g.card.kind];
        const name = (g.card.actor && g.card.actor.name) || 'Someone';
        return {
            ...g.card,
            title: `${name} ${BURST_SAY[g.card.kind] ? BURST_SAY[g.card.kind](g.cards.length) : `added ${g.cards.length} ${many}`}`,
            text: '',
            group: { count: g.cards.length, items: g.cards.slice(0, 20).map(groupItem), ...withViews(g.cards) },
            counts: { ...g.card.counts, people: g.cards.length },
            ...(one ? {} : {}),
        };
    });
}

/**
 * One card per thing (2026-11-13, the owner: "Why is it duplicating stuff … I should just show the post that she made,
 * not like duplicate on community"). Community opens a discussion thread for each paste, clip and video it lists, and
 * that thread (and its replies) reached the feed beside the thing itself, with the same picture. A card whose picture
 * another card shows is folded into the thing: the thing keeps its place, takes the thread's comment count, and takes
 * its author when the thing had nobody (pictures arrive without one). A reply whose thread was folded goes too.
 */
const pictureKey = (card) => {
    const t = card && card.media && card.media.thumb;
    if (!t) return null;
    try { const u = new URL(t); return `${u.host}${u.pathname}`.replace(/\/screenshot$/, ''); } catch { return null; }
};
const isDiscussion = (card) => card && card.site === 'community' && /^f:community:(thread|post):/.test(String(card.id || ''));
const threadOf = (url) => String(url || '').split('#')[0];
/**
 * A stream's "N people watched X live" card and its recording are one thing (2026-11-20, the owner's register #908:
 * "why are these duplicated?"): the recording keeps its card and takes the watchers; the watched card goes. Its
 * recording is the same person's that started last before the stream ended, within 12 hours (a person's streams do not
 * overlap; on production every recording card starts within a minute of its stream). One on another page stays.
 * `folded` gets watched id → recording id, so the page counts the watched row as shown when the recording is.
 */
function foldWatched(cards, folded = new Map()) {
    const recordings = cards.filter((c) => /^f:live:recording:/.test(String(c.id || '')) && c.subject);
    if (!recordings.length) return cards;
    const drop = new Set();
    for (const w of cards) {
        if (!/^f:live:watched:/.test(String(w.id || '')) || !w.subject) continue;
        const end = Date.parse(w.at || '');
        if (!Number.isFinite(end)) continue;
        let best = null;
        for (const r of recordings) {
            const at = Date.parse(r.at || '');
            if (r.subject !== w.subject || !Number.isFinite(at) || at > end || end - at > 12 * 3600_000) continue;
            if (!best || at > Date.parse(best.at)) best = r;
        }
        if (!best) continue;
        const watchers = Math.max(Number(w.counts && w.counts.watchers) || 0, Number(best.counts && best.counts.watchers) || 0);
        if (watchers > 0) best.counts = { ...(best.counts || {}), watchers };
        drop.add(w);
        folded.set(w.id, best.id);
    }
    return drop.size ? cards.filter((c) => !drop.has(c)) : cards;
}

/**
 * A person's restarts are one stream (12-11, Codex's feed review: thedonald's seven "went live: eink test" cards in eleven
 * minutes, Alex's five "N people watched Alex live" in an hour): a go-live within 30 minutes of the same person's previous
 * one, and a watched card that ended within an hour of the same person's previous one, fold into the run's newest card
 * (its address is the latest stream). A watched run keeps its peak: the most watchers any of its streams had. Chained, so a
 * long evening of short restarts is one card; another person's cards never join. `folded` as in foldWatched.
 */
const RESTART = [[/^f:live:stream:/, 30 * 60_000], [/^f:live:watched:/, 60 * 60_000]];
function foldRestarts(cards, folded = new Map()) {
    const drop = new Set();
    for (const [re, gap] of RESTART) {
        const runs = new Map();   // subject → the run being built (cards newest first)
        const mine = cards.filter((c) => re.test(String(c.id || '')) && c.subject && Number.isFinite(Date.parse(c.at || '')))
            .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        const done = [];
        for (const c of mine) {
            const run = runs.get(c.subject);
            if (run && Date.parse(run[run.length - 1].at) - Date.parse(c.at) <= gap) { run.push(c); continue; }
            if (run) done.push(run);
            runs.set(c.subject, [c]);
        }
        done.push(...runs.values());
        for (const run of done) {
            if (run.length < 2) continue;
            const [keep, ...rest] = run;
            const peak = Math.max(...run.map((c) => Number(c.counts && c.counts.watchers) || 0));
            if (peak > (Number(keep.counts && keep.counts.watchers) || 0)) {
                keep.counts = { ...(keep.counts || {}), watchers: peak };
                keep.title = String(keep.title || '').replace(/^[\d,]+ (people|person) watched/, `${peak.toLocaleString('en-US')} ${peak === 1 ? 'person' : 'people'} watched`);
            }
            for (const c of rest) { drop.add(c); folded.set(c.id, keep.id); }
        }
    }
    return drop.size ? cards.filter((c) => !drop.has(c)) : cards;
}

/**
 * A stream's Rundown card and its recording are one thing too (2026-11-20: a recording named after its episode, Live
 * #1002, sat beside "Rundown: <the same title>"; register #908 also asks for "the AI overview … and description" on
 * feed items): the recording keeps its card (the video, its counts) and takes the episode's logline as its words when
 * it has none; the Rundown card goes. Its recording is the same person's that started within 15 minutes of the
 * episode's air time (both are the stream's start). Rundown alone (kind=rundown) and an episode with no recording on
 * the page are not touched. `folded` as in foldWatched.
 */
function foldEpisodes(cards, folded = new Map()) {
    const recordings = cards.filter((c) => /^f:live:recording:/.test(String(c.id || '')) && c.subject);
    if (!recordings.length) return cards;
    const drop = new Set();
    for (const e of cards) {
        if (!/^f:live:episode:/.test(String(e.id || '')) || !e.subject) continue;
        const aired = Date.parse(e.at || '');
        if (!Number.isFinite(aired)) continue;
        let best = null, gap = Infinity;
        for (const r of recordings) {
            const d = Math.abs(Date.parse(r.at || '') - aired);
            if (r.subject !== e.subject || !(d <= 15 * 60_000) || d >= gap) continue;
            best = r; gap = d;
        }
        if (!best) continue;
        if (!best.text && e.text) best.text = e.text;
        drop.add(e);
        folded.set(e.id, best.id);
    }
    return drop.size ? cards.filter((c) => !drop.has(c)) : cards;
}

/**
 * One card per page of a site (12-11, the owner: "no need for this duplicate … the one with the title and more rich
 * content is already nicer"): cards of the same kind on the same site with the same address are one card, the one with
 * its own title and the most words and pictures; the larger counts of the others are kept on it.
 */
const REFABLE = /^f:[a-z][a-z0-9-]{0,39}:[a-z][a-z0-9_-]{0,39}:[A-Za-z0-9._:~-]{1,160}$/;
function oneCardPerPage(cards) {
    const GENERIC = /^(New post on (the |an )|News: a new story$)/i;
    const score = (c) => (GENERIC.test(String(c.title || '')) ? 0 : 1000) + String(c.text || '').length + (c.media ? 50 : 0);
    // Only where an address is one article (a blog post, a news story, a wiki page): Report's numbers share one address.
    // A Tips creator's distinct goals share one /u/<subject>/goals address, so each goal id stays its own card.
    const keyOf = (c) => (c && c.url && c.site && !/^f:[^:]+:goal:/.test(String(c.id || '')) && ['update', 'news', 'wiki'].includes(String(c.kind)) ? `${c.site}|${c.kind}|${c.url}` : null);
    const best = new Map();
    for (const c of cards) { const k = keyOf(c); if (k && (!best.has(k) || score(c) > score(best.get(k)))) best.set(k, c); }
    const out = [];
    for (const c of cards) {
        const k = keyOf(c);
        const keep = k ? best.get(k) : c;
        if (keep !== c) {
            // The card keeps the id that names a thread (a post's own id, not its address: an address holds a "/", and
            // the comment sheet can open no thread for it).
            if (!REFABLE.test(String(keep.id || '')) && REFABLE.test(String(c.id || ''))) keep.id = c.id;
            const counts = { ...(keep.counts || {}) };
            for (const [n, v] of Object.entries(c.counts || {})) if (Number(v) > (Number(counts[n]) || 0)) counts[n] = v;
            keep.counts = counts;
            continue;
        }
        out.push(c);
    }
    return out;
}

function oneCardPerThing(cards) {
    const byPicture = new Map();
    for (const c of cards) { const k = pictureKey(c); if (k && !isDiscussion(c) && !byPicture.has(k)) byPicture.set(k, c); }
    const folded = new Set();
    const out = [];
    for (const c of cards) {
        const k = pictureKey(c);
        const thing = k && isDiscussion(c) ? byPicture.get(k) : null;
        if (thing) {
            const counts = { ...(thing.counts || {}) };
            const theirs = Number(c.counts && c.counts.comments) || 0;
            if (theirs > (Number(counts.comments) || 0)) counts.comments = theirs;
            thing.counts = counts;
            if (!thing.actor && c.actor) { thing.actor = c.actor; if (!thing.subject && c.subject) thing.subject = c.subject; }
            folded.add(threadOf(c.url));
            continue;
        }
        out.push(c);
    }
    // A reply in a folded thread is part of that thing's comments, not a card of its own.
    return out.filter((c) => !(isDiscussion(c) && /^f:community:post:/.test(String(c.id || '')) && folded.has(threadOf(c.url))));
}

const DAY_MS = 24 * 60 * 60_000;
const engagement = (card) => {
    const c = card.counts || {};
    return Math.log1p(Math.max(0, Number(c.likes) || 0) + 2 * Math.max(0, Number(c.comments) || 0)
        + 0.2 * Math.max(0, Number(c.views) || 0) + 0.1 * Math.max(0, Number(c.watchers) || 0)) * 2;
};

/** The order the menu and the Pulse page show: live, the last week's best for you, then older. */
function compareRankedCards(a, b, { followed = new Set(), affinity = new Map(), now = Date.now() } = {}) {
    const liveOrder = Number(b.kind === 'live' && b.live_now === true) - Number(a.kind === 'live' && a.live_now === true);
    if (liveOrder) return liveOrder;
    const ageDays = (card) => {
        const at = Date.parse(card.at || '');
        return Number.isFinite(at) ? Math.max(0, (now - at) / DAY_MS) : Infinity;
    };
    const aAge = ageDays(a), bAge = ageDays(b);
    const staleOrder = Number(aAge > 7) - Number(bAge > 7);
    if (staleOrder) return staleOrder;
    const score = (card, age) => (Number.isFinite(age) ? Math.max(0, 7 - age) : 0)
        + engagement(card)
        + (card.subject && followed.has(card.subject) ? 4 : 0)
        + (card.site ? Math.min(2, 0.2 * (affinity.get(card.site) || 0)) : 0);
    const scoreOrder = score(b, bAge) - score(a, aAge);
    if (scoreOrder) return scoreOrder;
    const timeOrder = (Date.parse(b.at || '') || 0) - (Date.parse(a.at || '') || 0);
    return timeOrder || String(a.id).localeCompare(String(b.id));
}

function rankCards(cards, options) {
    return cards.slice().sort((a, b) => compareRankedCards(a, b, options));
}

/**
 * One site at a time (the owner, 11-16, the menu's feed: "a lot of these aren't organized right … wrong order"; three
 * Report cards, then three Deals cards from three hours): over the ranked list, a card from the same site as the one
 * before it waits for the next card from another site among the next six, and goes after it. A live stream keeps its
 * place; a list of one site (its own page, a site chip) is left as it is.
 */
function spreadCards(cards, { window = 6 } = {}) {
    if (new Set(cards.map((c) => c.site || '')).size < 2) return cards.slice();
    const rest = cards.slice();
    const out = [];
    while (rest.length) {
        const last = out[out.length - 1];
        let at = 0;
        const head = rest[0];
        if (last && head.site && head.site === last.site && !(head.kind === 'live' && head.live_now === true)) {
            const j = rest.slice(1, window + 1).findIndex((c) => (c.site || '') !== last.site);
            if (j >= 0) at = j + 1;
        }
        out.push(rest.splice(at, 1)[0]);
    }
    return out;
}

/**
 * A page that is not one person's or one site's (research/guests-and-feed.md §5.1; production 11-20, the signed-out
 * first page: three cards of one streamer's videos, four Report cards and three "joined" days): at most perActor cards
 * of a person and perSite of a site among a page's `want`; a live stream is not counted against its site. The others
 * wait (not shown, so the next page meets them again); a page that would be short takes them back in rank order.
 */
function capCards(cards, want, { perActor = 2, perSite = 3 } = {}) {
    const byActor = new Map(), bySite = new Map();
    const page = [], later = [];
    for (const c of cards) {
        if (page.length >= want) { later.push(c); continue; }
        const live = c.kind === 'live' && c.live_now === true;
        const actor = c.subject || null, site = c.site || '';
        if ((actor && (byActor.get(actor) || 0) >= perActor) || (!live && site && (bySite.get(site) || 0) >= perSite)) { later.push(c); continue; }
        page.push(c);
        if (actor) byActor.set(actor, (byActor.get(actor) || 0) + 1);
        if (!live && site) bySite.set(site, (bySite.get(site) || 0) + 1);
    }
    while (page.length < want && later.length) page.push(later.shift());
    return page.concat(later);
}

const ALIASES = {
    clip: 'clip', clips: 'clip', video: 'video', videos: 'video', recording: 'video', recordings: 'video',
    photo: 'pic', photos: 'pic', pic: 'pic', pics: 'pic', picture: 'pic', pictures: 'pic', post: 'post', posts: 'post',
    paste: 'paste', pastes: 'paste', stream: 'stream', streams: 'stream', live: 'live', game: 'game', games: 'game',
    update: 'update', updates: 'update', wiki: 'wiki', quest: 'quest', quests: 'quest', chat: 'chat', event: 'event',
    events: 'event', work: 'work', jobs: 'work', deal: 'deal', deals: 'deal', news: 'news', report: 'report',
    rundown: 'rundown', member: 'member', members: 'member', meme: 'meme', memes: 'meme', poll: 'poll', polls: 'poll',
    episode: 'episode', episodes: 'episode', space: 'space', spaces: 'space',
};

/** Search words, kind words and dates ("new clips from today") over one card. */
function searchMatches(card, query, { now = Date.now(), terms = true } = {}) {
    const q = clean(query, 80).toLowerCase();
    if (!q) return true;
    const kindWord = (q.match(/\b[a-z]+\b/g) || []).find((word) => ALIASES[word]);
    const kind = kindWord && ALIASES[kindWord];
    if (kind && card.kind !== kind && !(kind === 'stream' && card.kind === 'live')) return false;
    const day = String(card.at || '').slice(0, 10);
    if (/\btoday\b/.test(q) && day !== new Date(now).toISOString().slice(0, 10)) return false;
    if (/\byesterday\b/.test(q) && day !== new Date(now - 86_400_000).toISOString().slice(0, 10)) return false;
    const date = /\b\d{4}-\d{2}-\d{2}\b/.exec(q);
    if (date && day !== date[0]) return false;
    if (!terms) return true;
    const words = q.replace(/\b(clips?|videos?|recordings?|photos?|pics?|pictures?|posts?|pastes?|streams?|live|games?|updates?|jobs?|deals?|wikis?|quests?|polls?|episodes?|spaces?|from|today|yesterday|new)\b/g, '')
        .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '').trim();
    return !words || [card.title, card.text, card.site, card.site_name, card.kind, card.actor && card.actor.name]
        .some((v) => String(v || '').toLowerCase().includes(words));
}

/** The "Try" words under the search box. */
function searchExamples(cards) {
    const examples = [];
    const add = (text, reason) => { if (text && !examples.some((x) => x.text === text)) examples.push({ text, reason }); };
    for (const c of cards) if (c.actor && c.actor.name) add(c.actor.name, 'person');
    for (const kind of new Set(cards.map((c) => c.kind))) add(`new ${kind === 'pic' ? 'photos' : `${kind}s`}`, 'kind');
    if (cards.some((c) => String(c.at || '').slice(0, 10) === new Date().toISOString().slice(0, 10))) add('from today', 'date');
    return examples.slice(0, 8);
}

/** A feed card as the menu's older wall item (GET /api/v1/pulse shape): the same ids, another drawing. */
function wallItem(card) {
    return {
        id: card.id,
        source: { service: card.site, type: card.kind, id: card.id },
        title: card.title,
        text: card.text,
        url: card.url,
        picture_url: card.media ? card.media.thumb : null,
        origin: card.label === 'AI' ? 'ai' : (card.subject ? 'user' : 'system'),
        label: card.label || null,
        actor: card.actor ? { display_name: card.actor.name, avatar_url: card.actor.avatar } : null,
        occurred_at: card.at,
    };
}

module.exports = { bulkId, couponsRun, BULK_WORD, RUN_PAGE, SITE_NAMES, kindOf, cardOf, oneCardPerPage, oneCardPerThing, foldWatched, foldRestarts, foldEpisodes, foldCards, compareRankedCards, rankCards, spreadCards, capCards, searchMatches, searchExamples, wallItem, titleKey, clean, https };
