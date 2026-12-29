'use strict';
/**
 * The AI companies section of openvibe.network/privacy: OpenVibe.AI's one public list (GET /api/v1/ai-companies,
 * OpenVibe.AI server/companies.js) read on the server, kept for an hour, one line per company with its `says`
 * sentence, its source links and the day it was checked. No site keeps its own copy of what a company does.
 *
 *   NETWORK_PRIVACY_AI_COMPANIES=1   shows the section (off by default: the page is unchanged and AI is never asked)
 *
 * The list is the last good one: a 503, a timeout, a page that is not the list or a line without a company or a
 * sentence keeps the list read before, with the day it is from; with none yet the page says it could not be read,
 * never "no company". An empty list is "no company" only while it is fresh: once its hour is up (a read under way, or
 * failed) the page says the last good read listed none, with its day. One read at a time; a failed read is tried again
 * after a minute, not on every page view.
 */
const HOUR_MS = 3600_000;
const RETRY_MS = 60_000;
const TIMEOUT_MS = 3000;
const MAX_BYTES = 512 * 1024;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const httpsUrl = (v) => {
    if (typeof v !== 'string' || v.length > 2000) return null;
    try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch { return null; }
};
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function dayText(v) {
    const m = typeof v === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
    return `${MONTHS[+m[2] - 1]} ${+m[3]}, ${m[1]}`;
}
const hostOf = (url) => new URL(url).hostname.replace(/^www\./, '');

/** One company's line from AI's entry, or null when the entry is not one (no company name or no sentence). */
function lineOf(c) {
    if (!c || typeof c !== 'object') return null;
    const company = typeof c.company === 'string' ? c.company.trim().slice(0, 120) : '';
    const says = typeof c.says === 'string' ? c.says.trim().slice(0, 600) : '';
    if (!company || !says) return null;
    const sources = [];
    for (const v of [c.policy_url, c.keeps && c.keeps.source, c.trains && c.trains.source]) {
        const url = httpsUrl(v);
        if (url && !sources.includes(url)) sources.push(url);
    }
    return { company, says, sources, checked_on: dayText(c.checked_on) ? c.checked_on : null };
}

/** AI's answer as the list, or an Error: anything but a 200 whose every entry is a company line is a failed read. */
function parse(status, text) {
    if (status !== 200) return new Error(`status ${status}`);
    let body;
    try { body = JSON.parse(text); } catch { return new Error('not json'); }
    if (!body || !Array.isArray(body.companies)) return new Error('no companies');
    const lines = body.companies.map(lineOf);
    if (lines.some((l) => !l)) return new Error('a line without a company or a sentence');
    return lines;
}

/**
 * The answer's text, read no further than MAX_BYTES: a longer answer is a failed read, refused before it is held in
 * memory (a declared length over the cap is not read at all, a stream is cancelled at the first byte past it).
 */
async function bodyText(r) {
    const declared = Number(r.headers && typeof r.headers.get === 'function' ? r.headers.get('content-length') : NaN);
    const tooLarge = () => new Error('too large');
    if (declared > MAX_BYTES) {
        if (r.body && typeof r.body.cancel === 'function') r.body.cancel().catch(() => {});
        throw tooLarge();
    }
    if (!r.body || typeof r.body.getReader !== 'function') {
        const text = typeof r.text === 'function' ? await r.text() : '';
        if (Buffer.byteLength(text) > MAX_BYTES) throw tooLarge();
        return text;
    }
    const reader = r.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
            reader.cancel().catch(() => {});
            throw tooLarge();
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/**
 * The kept list. get() answers { companies, at, failedAt, expired } (companies null before the first good read;
 * expired once the list is an hour old): the kept list while it is less than an hour old; after that one read is
 * started and the kept list answers meanwhile, or the page waits for that read (at most TIMEOUT_MS) when there is none.
 */
function createAiCompanies({ aiUrl = process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700', fetchImpl = globalThis.fetch, now = Date.now, ttlMs = HOUR_MS, retryMs = RETRY_MS, timeoutMs = TIMEOUT_MS, log = console } = {}) {
    const url = `${String(aiUrl).replace(/\/+$/, '')}/api/v1/ai-companies`;
    const state = { companies: null, at: 0, failedAt: 0, tried: -Infinity, pending: null };
    const view = () => ({ companies: state.companies, at: state.at, failedAt: state.failedAt, expired: !!state.companies && now() - state.at >= ttlMs });

    async function read() {
        const r = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json', 'user-agent': 'OpenVibe.Network privacy page' } });
        const out = parse(r.status, await bodyText(r));
        if (out instanceof Error) throw out;
        return out;
    }

    function refresh() {
        if (state.pending) return state.pending;
        state.tried = now();
        state.pending = read().then((companies) => {
            state.companies = companies; state.at = now();
        }, (err) => {
            state.failedAt = now();
            log.warn(`[privacy] AI companies read failed (${err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message) || 'error'}); ${state.companies ? 'keeping the last good list' : 'no list yet'}`);
        }).finally(() => { state.pending = null; });
        return state.pending;
    }

    async function get() {
        const t = now();
        if (state.companies && t - state.at < ttlMs) return view();
        if (!state.pending && t - state.tried >= retryMs) refresh();
        if (state.pending && !state.companies) await state.pending;
        return view();
    }

    return { get, refresh, url };
}

/** The kept list is not the current answer: past its hour (a read under way) or a read failed since. */
const notCurrent = ({ at, failedAt, expired }) => !!expired || failedAt > at;
const dayOf = (at) => `<time datetime="${new Date(at).toISOString()}">${esc(dayText(new Date(at).toISOString().slice(0, 10)))}</time>`;

/** The section's HTML, for what get() answered. */
function render({ companies, at, failedAt, expired }) {
    const style = '<style>.ov-ai-co{list-style:none;padding:0}.ov-ai-co li{margin:0 0 14px;overflow-wrap:anywhere}'
        + '.ov-ai-co .ov-ai-co-meta{display:flex;flex-wrap:wrap;align-items:center;gap:0 14px;font-size:14px;color:var(--text-muted)}'
        + '@media (pointer:coarse){.ov-ai-co .ov-ai-co-meta a{display:inline-flex;align-items:center;min-height:44px}}</style>';
    const intro = '<p>When something you do on OpenVibe goes to AI, one of these companies may get what you send. Each line says what that company does with it, from its own pages.</p>';
    if (!companies) {
        return `${style}${intro}<p>The list could not be loaded just now. Try again in a few minutes.</p>`;
    }
    if (!companies.length) {
        // "No company" is said only of a fresh answer; an old empty one is only what that check found, on its day.
        return notCurrent({ at, failedAt, expired })
            ? `${style}${intro}<p>The last successful check listed no companies (${dayOf(at)}).</p>`
            : `${style}${intro}<p>Right now no site sends work to an AI company.</p>`;
    }
    const old = failedAt > at
        ? `<p class="ov-ai-co-meta">This list is from ${dayOf(at)}: it could not be loaded again since.</p>`
        : '';
    const items = companies.map((c) => {
        const links = c.sources.length
            ? `Sources: ${c.sources.map((u) => `<a href="${esc(u)}" rel="noopener">${esc(hostOf(u))}</a>`).join(' ')}`
            : 'No source yet';
        const checked = c.checked_on ? `<span>Checked <time datetime="${esc(c.checked_on)}">${esc(dayText(c.checked_on))}</time></span>` : '<span>Not checked yet</span>';
        return `<li><b>${esc(c.company)}</b>: ${esc(c.says)}<span class="ov-ai-co-meta"><span>${links}</span>${checked}</span></li>`;
    }).join('');
    return `${style}${intro}${old}<ul class="ov-ai-co">${items}</ul>`;
}

const TITLE = 'AI companies';
const ANCHOR = 'ai-companies';

/** The privacy page with the section after "Who we share with" (and in its table of contents); at the end without it. */
function insert(html, section) {
    const block = `<section><h2 id="${ANCHOR}">${TITLE}</h2>${section}</section>`;
    const who = /<section><h2 id="([^"]+)">Who we share with<\/h2>[\s\S]*?<\/section>/.exec(html);
    let out = who ? html.slice(0, who.index + who[0].length) + '\n' + block + html.slice(who.index + who[0].length)
        : html.replace('<nav class="ov-legal-more"', () => `${block}\n<nav class="ov-legal-more"`);
    const toc = who && `<li><a href="#${who[1]}">Who we share with</a></li>`;
    if (toc && out.includes(toc)) out = out.replace(toc, `${toc}<li><a href="#${ANCHOR}">${TITLE}</a></li>`);
    return out;
}

/** The page's Cache-Control for what get() answered: a page with no list, or one that is not current, is asked again. */
const cacheControl = (list) => (list && list.companies && !notCurrent(list) ? 'public, max-age=300' : 'no-cache');

const enabled = () => process.env.NETWORK_PRIVACY_AI_COMPANIES === '1';

module.exports = { createAiCompanies, render, insert, parse, cacheControl, enabled, HOUR_MS, ANCHOR, MAX_BYTES };
