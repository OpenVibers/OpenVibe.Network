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
// ═══════════════════════════════════════════════════════════════
const MAX = 20;
const SHORT_BIO = 40;
const PLACEHOLDER_RE = /\b(lorem|ipsum|todo|tbd|placeholder|coming soon|description here|bio here|test account)\b/i;

const SERVICES = {
    discord: {
        label: 'Discord server',
        id_re: /^[A-Za-z0-9-]{2,32}$/,
        page: (id) => `https://discord.com/invite/${id}`,
        name_rule: { punctuation: true, say: 'A server name may hold dots, so only the exact name is done.' },
        slots: {
            icon: { seen: 'the server list on the left, 48 px, round', upload: 'at least 512 x 512' },
            banner: { seen: 'above the channel list, 240 px wide', upload: '960 x 540' },
            splash: { seen: 'behind the invite page, full screen', upload: '1920 x 1080' },
        },
    },
    telegram: {
        label: 'Telegram account',
        id_re: /^[A-Za-z][A-Za-z0-9_]{3,31}$/,
        page: (id) => `https://t.me/${id}`,
        name_rule: { punctuation: true, say: 'A Telegram name may hold dots (the @username may not), so only the exact name is done.' },
        slots: { photo: { seen: 'the t.me page at 122 px and chat lists at about 50 px, round', upload: 'at least 512 x 512' } },
    },
    github: {
        label: 'GitHub account',
        id_re: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/,
        page: (id) => `https://github.com/${id}`,
        name_rule: { punctuation: true, say: 'A GitHub name may hold dots (the login may not), so only the exact name is done.' },
        slots: { avatar: { seen: 'the profile page at about 100 to 260 px and beside names at 20 px, rounded', upload: 'at least 500 x 500' } },
    },
};

/** 'discord:abc=Name, github:x=Name' → [{ service, id, name }]: known services, one each, at most 20. */
function parseList(raw) {
    const out = [];
    const seen = new Set();
    for (const part of String(raw || '').split(',')) {
        const m = /^\s*([a-z]+):([^=\s]+)\s*=\s*(\S(?:.*\S)?)\s*$/.exec(part);
        const svc = m && SERVICES[m[1]];
        if (!svc || !svc.id_re.test(m[2]) || m[3].length > 64) continue;
        const key = `${m[1]}:${m[2].toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ service: m[1], id: m[2], name: m[3] });
        if (out.length >= MAX) break;
    }
    return out;
}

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

function picture(svc, slot, url, missingSay) {
    const s = svc.slots[slot];
    const shown = { url: url || null, seen: s.seen, upload: s.upload };
    return url ? field(slot, 'ok', shown, `Shown. Look at it where it is seen (${s.seen}) before calling it done.`)
        : field(slot, 'missing', shown, missingSay);
}

// ── Each service's public facts → fields ──

function discordFields(svc, want, inv) {
    const g = inv.guild || {};
    const has = (f) => Array.isArray(g.features) && g.features.includes(f);
    const cdn = (kind, hash) => (hash ? `https://cdn.discordapp.com/${kind}/${g.id}/${hash}.png?size=1024` : null);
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
        // A username nobody holds still answers 200, titled "Telegram: Contact @name" and with no page title block.
        if (!title || /^Telegram: Contact @/.test(title) || !/tgme_page_title/.test(r.body)) return null;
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

/** A GET helper over fetch: no cookies, no sign-in, 10 seconds at most. */
function fetchGet(fetchImpl = fetch) {
    return async (url, kind) => {
        const res = await fetchImpl(url, {
            method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10000),
            headers: { 'User-Agent': 'OpenVibe.Network brand readback', Accept: kind === 'json' ? 'application/json' : 'text/html' },
        });
        const text = await res.text();
        let body = text;
        if (kind === 'json') { try { body = JSON.parse(text); } catch { body = null; } }
        return { status: res.status, body };
    };
}

/** Reads each listed account's public page now and judges it. A page that cannot be read is 'unread', never done. */
async function readBack(list, { get = fetchGet() } = {}) {
    const out = [];
    for (const want of list) {
        try { out.push(verdict(want, await READERS[want.service](get, want.id))); } catch (err) {
            const v = verdict(want, null);
            out.push({ ...v, state: 'unread', say: `The public page could not be read: ${err.message}.` });
        }
    }
    return out;
}

module.exports = { SERVICES, parseList, judgeName, verdict, readBack, fetchGet };
