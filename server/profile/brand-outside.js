'use strict';
// ═══════════════════════════════════════════════════════════════
// Brand accounts on outside services, read back (plan new 373): for each listed Discord server, Telegram account or
// GitHub account, what a signed-out visitor sees on its public page now, field by field. Read only: it signs in to
// nothing and changes nothing, and a note or an earlier attempt counts for nothing; only the public page does.
//
//   discord:<invite code>=OpenVibe.Network,telegram:<username>=OpenVibe.Help,github:<login>=OpenVibe.Network
//
// Each service records its own picture slots (where the picture is seen, at what size) and its own name rule: may the
// name hold dots and other punctuation? Where it may, only the exact brand name is done; where it may not, the same
// letters with a space for each mark (OpenVibe Network) are the accepted fallback. An empty list reads nothing.
//
// Each picture the page shows is downloaded (its first 64 KB, from the service's own image host only) and its real
// width and height are read from the file (brand-picture.js sizeOf). A picture is done only when it has the slot's
// shape and, where the service serves the uploaded file, at least the slot's upload size; where the service serves
// every picture at one fixed size (Telegram 320 px, GitHub 460 px) only that copy can be checked. A picture whose size
// cannot be read is never done.
// ═══════════════════════════════════════════════════════════════
const MAX = 20;
const SHORT_BIO = 40;
const { sizeOf, HEAD_BYTES } = require('./brand-picture');

const PLACEHOLDER_RE = /\b(lorem|ipsum|todo|tbd|placeholder|coming soon|description here|bio here|test account)\b/i;

const SERVICES = {
    discord: {
        label: 'Discord server',
        id_re: /^[A-Za-z0-9-]{2,32}$/,
        same_id: (id) => id, // invite codes are case-sensitive: AbCd and abcd are two invites
        page: (id) => `https://discord.com/invite/${id}`,
        name_rule: { punctuation: true, say: 'A server name may hold dots, so only the exact name is done.' },
        // The CDN serves the uploaded file at ?size=4096 (it never enlarges it), so its real size can be read.
        picture_host: /^cdn\.discordapp\.com$/,
        slots: {
            icon: { seen: 'the server list on the left, 48 px, round', upload: 'at least 512 x 512', width: 512, height: 512 },
            banner: { seen: 'above the channel list, 240 px wide', upload: '960 x 540', width: 960, height: 540 },
            splash: { seen: 'behind the invite page, full screen', upload: '1920 x 1080', width: 1920, height: 1080 },
        },
    },
    telegram: {
        label: 'Telegram account',
        id_re: /^[A-Za-z][A-Za-z0-9_]{3,31}$/,
        same_id: (id) => id.toLowerCase(),
        page: (id) => `https://t.me/${id}`,
        name_rule: { punctuation: true, say: 'A Telegram name may hold dots (the @username may not), so only the exact name is done.' },
        picture_host: /^cdn\d{1,2}\.(?:telesco\.pe|cdn-telegram\.org)$/,
        // t.me shows every photo as a 320 x 320 copy, whatever was uploaded.
        slots: { photo: { seen: 'the t.me page at 122 px and chat lists at about 50 px, round', upload: 'at least 512 x 512', width: 512, height: 512, served: 320 } },
    },
    github: {
        label: 'GitHub account',
        id_re: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/,
        same_id: (id) => id.toLowerCase(),
        page: (id) => `https://github.com/${id}`,
        name_rule: { punctuation: true, say: 'A GitHub name may hold dots (the login may not), so only the exact name is done.' },
        picture_host: /^avatars\.githubusercontent\.com$/,
        // avatars.githubusercontent.com serves every avatar at 460 x 460 at most, whatever was uploaded.
        slots: { avatar: { seen: 'the profile page at about 100 to 260 px and beside names at 20 px, rounded', upload: 'at least 500 x 500', width: 500, height: 500, served: 460 } },
    },
};

/**
 * 'discord:abc=Name, github:x=Name' → { list: [{ service, id, name }], skipped: [{ entry, why }] }: known services, one
 * each, at most 20. Every entry that is not read is named in skipped, so a list is never reported complete while one of
 * its accounts was dropped unread.
 */
function readList(raw) {
    const list = [];
    const skipped = [];
    const seen = new Map();
    for (const part of String(raw || '').split(',')) {
        const entry = part.trim();
        if (!entry) continue;
        const m = /^([a-z]+):([^=\s]+)\s*=\s*(\S(?:.*\S)?)$/.exec(entry);
        const svc = m && SERVICES[m[1]];
        let why = '';
        if (!m) why = 'not service:id=Name';
        else if (!svc) why = `unknown service ${m[1]} (discord, telegram or github)`;
        else if (!svc.id_re.test(m[2])) why = `not a valid ${m[1]} id`;
        else if (m[3].length > 64) why = 'the name is longer than 64 characters';
        if (why) { skipped.push({ entry, why }); continue; }
        const key = `${m[1]}:${svc.same_id(m[2])}`;
        if (seen.has(key)) {
            if (seen.get(key) !== m[3]) skipped.push({ entry, why: `listed again with another name (${seen.get(key)})` });
            continue;
        }
        if (list.length >= MAX) { skipped.push({ entry, why: `more than ${MAX} accounts are listed` }); continue; }
        seen.set(key, m[3]);
        list.push({ service: m[1], id: m[2], name: m[3] });
    }
    return { list, skipped };
}
const parseList = (raw) => readList(raw).list;

const field = (name, state, shown, say) => ({ field: name, state, shown, say });
const fallbackName = (name) => name.replace(/[^A-Za-z0-9]+/g, ' ').trim();

/** The shown name against the listed one, by the service's own rule on punctuation. */
function judgeName(rule, shown, want) {
    if (!shown) return field('name', 'missing', null, 'No name shows.');
    if (shown === want) return field('name', 'ok', shown, 'Shows the listed name.');
    const plain = fallbackName(want);
    if (plain !== want && shown === plain) {
        return rule.punctuation ? field('name', 'partial', shown, `${rule.say} Change it to ${want}.`)
            : field('name', 'ok', shown, `This form takes no punctuation, so ${plain} is the accepted form of ${want}.`);
    }
    if (shown.toLowerCase() === want.toLowerCase()) return field('name', 'partial', shown, `Capital letters differ from ${want}.`);
    return field('name', 'missing', shown, `Shows ${shown}, not ${want}.`);
}

function judgeText(name, text, none) {
    if (!text) return field(name, 'missing', null, none);
    if (PLACEHOLDER_RE.test(text)) return field(name, 'partial', text, 'Reads like a placeholder.');
    if (text.length < SHORT_BIO) return field(name, 'partial', text, 'Too short to say what this account is.');
    return field(name, 'ok', text, 'Shows a full description.');
}

// A shown picture starts as not done: only its measured size (pictureSize) can make it ok.
function picture(svc, slot, url, missingSay) {
    const s = svc.slots[slot];
    const shown = { url: url || null, seen: s.seen, upload: s.upload, measured: null };
    return url ? field(slot, 'partial', shown, 'Shown, but its size has not been read, so it is not done.')
        : field(slot, 'missing', shown, missingSay);
}

const SHAPE_SLACK = 0.01; // 1 %: a rounding pixel is not a stretch
const px = (w, h) => `${w} x ${h} px`;

/** A picture's measured size ({ width, height } or { error }) against its slot: { state, say }. */
function judgeSize(svcLabel, s, m) {
    if (!m || m.error || !m.width) return { state: 'partial', say: `Its size could not be read (${(m && m.error) || 'not read'}), so it is not done.` };
    const got = px(m.width, m.height);
    const shape = (m.width / m.height) / (s.width / s.height);
    if (Math.abs(shape - 1) > SHAPE_SLACK) {
        return { state: 'partial', say: `It is ${got}, not the shape of the slot (${s.upload}): it is stretched or cut where it is seen (${s.seen}).` };
    }
    if (s.served) {
        if (Math.min(m.width, m.height) < s.served) {
            return { state: 'partial', say: `The public copy is ${got}, smaller than the ${s.served} px ${svcLabel} serves: the upload was too small and looks blurred. Upload ${s.upload}.` };
        }
        return { state: 'ok', say: `The public copy is ${got}, the slot's shape. ${svcLabel} serves every picture at ${s.served} px, so the uploaded size (${s.upload}) cannot be read here.` };
    }
    if (m.width < s.width || m.height < s.height) {
        return { state: 'partial', say: `It is ${got}, smaller than the slot's upload size (${s.upload}): it is enlarged and blurs where it is seen (${s.seen}).` };
    }
    return { state: 'ok', say: `It is ${got}: the slot's shape and at least its upload size (${s.upload}).` };
}

/** Downloads each shown picture from the service's own image host and judges its real size; never throws. */
async function pictureSize(svc, f, get) {
    const s = svc.slots[f.field];
    let m;
    let host = '';
    try { host = new URL(f.shown.url).host; } catch { /* not an address */ }
    if (!svc.picture_host.test(host)) m = { error: `it is not on ${svc.label.split(' ')[0]}'s own image host` };
    else {
        try {
            const r = await get(f.shown.url, 'picture');
            m = r.status === 200 || r.status === 206 ? (sizeOf(r.body) || { error: 'not a picture this check can read' }) : { error: `the image host answered ${r.status}` };
        } catch (err) { m = { error: err.message || 'the image host did not answer' }; }
    }
    const { state, say } = judgeSize(svc.label.split(' ')[0], s, m);
    return { ...f, state, say, shown: { ...f.shown, measured: m.error ? null : { type: m.type, width: m.width, height: m.height } } };
}

// ── Each service's public facts → fields ──

function discordFields(svc, want, inv) {
    const g = inv.guild || {};
    const has = (f) => Array.isArray(g.features) && g.features.includes(f);
    const cdn = (kind, hash) => (hash ? `https://cdn.discordapp.com/${kind}/${g.id}/${hash}.png?size=4096` : null);
    const slotFor = (slot, kind, hash, feature, need) => (hash || has(feature) ? picture(svc, slot, cdn(kind, hash), `No ${slot} is set.`)
        : field(slot, 'unavailable', { seen: svc.slots[slot].seen, upload: svc.slots[slot].upload }, `Discord opens this slot only for ${need} servers. Not counted.`));
    return [
        judgeName(svc.name_rule, g.name, want.name),
        picture(svc, 'icon', cdn('icons', g.icon), 'Shows the first letters, not a brand picture.'),
        slotFor('banner', 'banners', g.banner, 'BANNER', 'boosted'),
        slotFor('splash', 'splashes', g.splash, 'INVITE_SPLASH', 'boosted'),
        g.description || has('COMMUNITY') ? judgeText('description', g.description, 'No server description shows.')
            : field('description', 'unavailable', null, 'Only community servers show a description. Not counted.'),
        inv.expires_at ? field('invite', 'partial', inv.expires_at, `This invite stops working at ${inv.expires_at}. List one that never ends.`)
            : field('invite', 'ok', svc.page(want.id), `The invite never ends.${has('DISCOVERABLE') ? ' The server is also in Server Discovery.' : ''}`),
    ];
}

function telegramFields(svc, want, p) {
    const defaultPic = !p.image || /^https:\/\/telegram\.org\/img\//.test(p.image);
    const defaultBio = !p.description || /^You can contact @\S+ right away\.?$/.test(p.description);
    return [
        judgeName(svc.name_rule, p.title, want.name),
        picture(svc, 'photo', defaultPic ? null : p.image, 'No photo: the page shows Telegram\'s own mark.'),
        judgeText('description', defaultBio ? '' : p.description, 'No bio shows, only Telegram\'s default line.'),
        field('public', 'ok', svc.page(want.id), 'Anyone can open the page and find the @username.'),
    ];
}

function githubFields(svc, want, u) {
    const isOrg = u.type === 'Organization';
    const blog = String(u.blog || '').trim();
    return [
        judgeName(svc.name_rule, u.name, want.name),
        picture(svc, 'avatar', u.avatar_url, 'No avatar shows.'),
        judgeText('description', isOrg ? u.description : u.bio, 'No description shows.'),
        /^https:\/\//.test(blog) ? field('link', 'ok', blog, 'The website link shows.')
            : field('link', blog ? 'partial' : 'missing', blog || null, blog ? 'The website link is not an https address.' : 'No website link shows.'),
        ...(isOrg ? [u.is_verified ? field('verified', 'ok', true, 'Shows the verified domain badge.')
            : field('verified', 'missing', false, 'No verified domain badge shows.')] : []),
    ];
}

// ── Reading the public pages (signed out, GET only) ──

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#'
    ? String.fromCodePoint(parseInt(e[1].toLowerCase() === 'x' ? e.slice(2) : e.slice(1), e[1].toLowerCase() === 'x' ? 16 : 10))
    : ENTITIES[e.toLowerCase()] ?? m));
function meta(html, prop) {
    const m = new RegExp(`<meta[^>]+property="${prop}"[^>]+content="([^"]*)"`, 'i').exec(html);
    return m ? decode(m[1]).trim() : '';
}

const READERS = {
    async discord(get, id) {
        const r = await get(`https://discord.com/api/v10/invites/${encodeURIComponent(id)}?with_counts=true&with_expiration=true`, 'json');
        if (r.status === 404) return null;
        if (r.status !== 200 || !r.body || !r.body.guild) throw new Error(`Discord answered ${r.status}`);
        return r.body;
    },
    async telegram(get, id) {
        const r = await get(`https://t.me/${encodeURIComponent(id)}`, 'text');
        if (r.status !== 200) throw new Error(`Telegram answered ${r.status}`);
        const title = meta(r.body, 'og:title');
        // A username nobody holds still answers 200, titled "Telegram: Contact @name" and with no page title block. Only
        // that page says the account is not there; any other page (a check, an error, a cut-off answer) is not read.
        if (title.toLowerCase() === `telegram: contact @${id.toLowerCase()}` && !/tgme_page_title/.test(r.body)) return null;
        if (!title || !/tgme_page_title/.test(r.body)) throw new Error('Telegram answered a page that is not a profile');
        return { title, description: meta(r.body, 'og:description'), image: meta(r.body, 'og:image') };
    },
    async github(get, id) {
        const r = await get(`https://api.github.com/users/${encodeURIComponent(id)}`, 'json');
        if (r.status === 404) return null;
        if (r.status !== 200 || !r.body) throw new Error(`GitHub answered ${r.status}`);
        if (r.body.type !== 'Organization') return r.body;
        const o = await get(`https://api.github.com/orgs/${encodeURIComponent(id)}`, 'json');
        if (o.status !== 200 || !o.body) throw new Error(`GitHub answered ${o.status}`);
        return { ...o.body, type: 'Organization' };
    },
};
const FIELDS = { discord: discordFields, telegram: telegramFields, github: githubFields };

/** One account's public facts → its fields and state: complete only when every counted field is ok. */
function verdict(want, facts) {
    const svc = SERVICES[want.service];
    const base = { service: want.service, label: svc.label, id: want.id, expected_name: want.name, page: svc.page(want.id), name_rule: svc.name_rule.say };
    if (!facts) return { ...base, state: 'missing', fields: [], say: 'The public page shows no such account.' };
    const fields = FIELDS[want.service](svc, want, facts);
    const counted = fields.filter((f) => f.state !== 'unavailable');
    return { ...base, state: counted.every((f) => f.state === 'ok') ? 'complete' : 'partial', fields };
}

const HOSTS = new Set(['discord.com', 't.me', 'api.github.com']);
const PICTURE_HOSTS = Object.values(SERVICES).map((s) => s.picture_host);
const allowed = (kind, host) => (kind === 'picture' ? PICTURE_HOSTS.some((re) => re.test(host)) : HOSTS.has(host));
const MAX_HOPS = 3;
const MAX_BYTES = 1024 * 1024;

/** A picture's first HEAD_BYTES (enough for its header): the stream is read no further. */
async function headBytes(res) {
    if (!res.body || typeof res.body.getReader !== 'function') return Buffer.from(await res.arrayBuffer()).subarray(0, HEAD_BYTES);
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    try {
        while (size < HEAD_BYTES) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(Buffer.from(value));
            size += value.byteLength;
        }
    } finally { reader.cancel().catch(() => {}); }
    return Buffer.concat(parts).subarray(0, HEAD_BYTES);
}

/** The body as text, at most maxBytes: a longer answer is refused, not read to the end. */
async function cappedText(res, maxBytes) {
    if (!res.body || typeof res.body.getReader !== 'function') {
        const text = await res.text();
        if (Buffer.byteLength(text) > maxBytes) throw new Error(`answered more than ${maxBytes} bytes`);
        return text;
    }
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { reader.cancel().catch(() => {}); throw new Error(`answered more than ${maxBytes} bytes`); }
        parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts).toString('utf8');
}

/**
 * A GET helper over fetch: no cookies, no sign-in. Only the three services' fixed https hosts are asked; a redirect is
 * followed by hand only to the same host (GitHub moves a renamed login, at most three hops), never off it. One timeout
 * covers every hop and the body, and a body over 1 MB is refused.
 */
function fetchGet(fetchImpl = fetch, { timeoutMs = 10000, maxBytes = MAX_BYTES } = {}) {
    return async (url, kind) => {
        const signal = AbortSignal.timeout(timeoutMs);
        let at = new URL(url);
        for (let hop = 0; ; hop++) {
            if (at.protocol !== 'https:' || !allowed(kind, at.host)) throw new Error(`refused to read ${at.host}`);
            const headers = { 'User-Agent': 'OpenVibe.Network brand readback', Accept: kind === 'json' ? 'application/json' : kind === 'picture' ? 'image/*' : 'text/html' };
            if (kind === 'picture') headers.Range = `bytes=0-${HEAD_BYTES - 1}`;
            const res = await fetchImpl(at.href, { method: 'GET', redirect: 'manual', signal, headers });
            const to = res.status >= 300 && res.status < 400 && res.headers && res.headers.get('location');
            if (to) {
                const next = new URL(to, at);
                if (hop >= MAX_HOPS || next.protocol !== 'https:' || next.host !== at.host) {
                    if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
                    return { status: res.status, body: null };
                }
                if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
                at = next;
                continue;
            }
            if (kind === 'picture') return { status: res.status, body: await headBytes(res) };
            const text = await cappedText(res, maxBytes);
            let body = text;
            if (kind === 'json') { try { body = JSON.parse(text); } catch { body = null; } }
            return { status: res.status, body };
        }
    };
}

/** Each shown picture measured (in parallel), then the account's state again from its fields. */
async function measurePictures(account, get) {
    const svc = SERVICES[account.service];
    const fields = await Promise.all(account.fields.map((f) => (f.field in svc.slots && f.shown && f.shown.url ? pictureSize(svc, f, get) : f)));
    const counted = fields.filter((f) => f.state !== 'unavailable');
    return { ...account, fields, state: counted.every((f) => f.state === 'ok') ? 'complete' : 'partial' };
}

/** Reads each listed account's public page now and judges it. A page that cannot be read is 'unread', never done. */
async function readBack(list, { get = fetchGet() } = {}) {
    const out = [];
    for (const want of list) {
        try {
            const v = verdict(want, await READERS[want.service](get, want.id));
            out.push(v.fields.length ? await measurePictures(v, get) : v);
        } catch (err) {
            const v = verdict(want, null);
            out.push({ ...v, state: 'unread', say: `The public page could not be read: ${err.message}.` });
        }
    }
    return out;
}

module.exports = { SERVICES, readList, parseList, judgeName, judgeSize, verdict, readBack, fetchGet };
