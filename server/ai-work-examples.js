'use strict';
// Read existing anonymous publication lists only. Never forward their full records, follow a redirect,
// fetch an individual page (which can generate work), or retain examples through a failed refresh.
const ORIGINS = Object.freeze({ live: 'https://openvibe.live', rundown: 'https://openvibe.live',
    food: 'https://openvibe.food', blog: 'https://openvibe.blog', trade: 'https://openvibe.trade' });
const text = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|apos|#39|#\d+|#x[\da-f]+);/gi, (v) => {
    const names = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'" };
    if (names[v]) return names[v];
    const n = v[2].toLowerCase() === 'x' ? parseInt(v.slice(3), 16) : parseInt(v.slice(2), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}).replace(/\s+/g, ' ').trim().slice(0, 180);
function link(value, origin) {
    if (typeof value !== 'string' || !value.trim()) return null; // never turn a missing address into the site's home page
    try { const u = new URL(value, origin); return u.origin === origin && !u.username && !u.password && !u.search && !u.hash ? u.href : null; } catch { return null; }
}
// Live's moments feed names a clip's canonical OpenVibe.Video page: /c/<id>, or /watch?v=<watch id> when Media minted one.
function videoLink(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const u = new URL(value);
        if (u.origin !== 'https://openvibe.video' || u.username || u.password || u.hash) return null;
        if (/^\/c\/[1-9]\d{0,15}$/.test(u.pathname) && !u.search) return u.href;
        const keys = [...u.searchParams.keys()];
        return u.pathname === '/watch' && keys.length === 1 && keys[0] === 'v' && /^[A-Za-z0-9_-]{11}$/.test(u.searchParams.get('v')) ? u.href : null;
    } catch { return null; }
}
function picture(value) {
    try {
        const u = new URL(value);
        return u.protocol === 'https:' && !u.username && !u.password && !u.search &&
            ['openvibe.live', 'openvibe.media'].includes(u.hostname) ? u.href : null;
    } catch { return null; }
}
function item(key, title, url, at, image) {
    const href = (key === 'live' && videoLink(url)) || link(url, ORIGINS[key]), name = text(title);
    if (!href || !name) return null;
    return { title: name, url: href, published_at: Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null,
        ...(picture(image) ? { image: picture(image) } : {}) };
}
function parse(key, body) {
    let items = [];
    if (key === 'live') items = (Array.isArray(body.items) ? body.items : []).filter((x) => x.ai === true && x.kind === 'clip')
        .map((x) => item(key, x.title, x.href, x.created_at, x.thumbnail_url || x.image_url));
    if (key === 'rundown') items = (Array.isArray(body.topics) ? body.topics : [])
        .filter((x) => typeof x.slug === 'string' && /^[a-z0-9-]+$/i.test(x.slug))
        .map((x) => item(key, x.title || x.headline, `/rundown/t/${x.slug}`, x.last_seen_at || x.first_seen_at));
    if (key === 'food') items = [...String(body).matchAll(/<h2[^>]*>\s*<a\s+href="(\/recipes\/library\/[a-z0-9-]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
        .map((m) => item(key, m[2], m[1]));
    if (key === 'blog') items = [...String(body).matchAll(/Latest:\s*<a\s+href="(\/desks\/(?!satire\/)[a-z0-9-]+\/[a-z0-9-]+)"[^>]*>([\s\S]*?)<\/a>\s*\(<time[^>]*datetime="([^"]+)"/gi)]
        .map((m) => item(key, m[2], m[1], m[3])).sort((a, b) => (b?.published_at || '').localeCompare(a?.published_at || ''));
    const brief = key === 'trade' ? String(body).match(/<section\b[^>]*\bid="market-brief"[^>]*>([\s\S]*?)<\/section>/i)?.[1] || '' : '';
    if (key === 'trade') items = [...brief.matchAll(/href="(\/market\/(\d{4}-\d{2}-\d{2}))"/g)]
        .map((m) => item(key, `Market brief · ${m[2]}`, m[1], m[2]));
    return [...new Map(items.filter(Boolean).map((x) => [x.url, x])).values()].slice(0, 2);
}
const LISTS = Object.freeze({ live: '/api/content/moments?type=clips&sort=new&limit=2', rundown: '/api/rundown/topics?sort=recent&limit=2',
    food: '/recipes/library', blog: '/desks', trade: '/' });
async function boundedBody(response) {
    if (!response.body?.getReader) throw new Error('No readable list');
    const reader = response.body.getReader(), chunks = []; let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read(); if (done) break;
            size += value.byteLength; if (size > 1_000_000) throw new Error('List too large'); chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks).toString('utf8');
    } finally { await reader.cancel().catch(() => {}); }
}
function createExamples({ fetchImpl = globalThis.fetch, now = Date.now, ttlMs = 60_000 } = {}) {
    let kept = null, at = 0, reading = null;
    return async () => {
        if (kept && now() - at < ttlMs) return kept;
        reading ||= Promise.all(Object.entries(LISTS).map(async ([key, path]) => {
            try {
                const response = await fetchImpl(ORIGINS[key] + path, { credentials: 'omit', redirect: 'error',
                    headers: { Accept: key === 'live' || key === 'rundown' ? 'application/json' : 'text/html' }, signal: AbortSignal.timeout(4000) });
                if (!response.ok) return [key, []];
                const body = await boundedBody(response);
                return [key, parse(key, key === 'live' || key === 'rundown' ? JSON.parse(body) : body)];
            } catch { return [key, []]; }
        })).then((entries) => { kept = Object.fromEntries(entries); at = now(); return kept; }).finally(() => { reading = null; });
        return reading;
    };
}
module.exports = { createExamples, parse };
