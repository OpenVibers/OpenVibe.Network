#!/usr/bin/env node
'use strict';
// Proves the /api/ limit the RUNNING proxy enforces, not the file on disk (12-09: a reload that changed the zone's key was
// refused by nginx's master while systemd said "Reloaded", so the old key kept charging CORS preflights).
//
//   node scripts/verify-api-limit.js [--base https://openvibe.network] [--origin https://openvibe.my]
//                                    [--path /api/health] [--count 400]
//
// 1. Preflights: --count OPTIONS at once (more than the burst of 240). None may be refused: they are not counted.
// 2. Refusals: --count GETs at once, enough to pass the limit. Every refused one must be a 429 the page can read: CORS
//    for the origin with credentials, Retry-After exposed to it, and a problem+json body. Other answers (the app's own JSON) are left as they are.
// Exit 0 when both hold, 1 when one fails, 2 when the limit was never reached (raise --count). A request that failed
// to answer counts as a failure, never as a pass. Run it after every hand reload of nginx; it only reads.

const DEFAULTS = { base: 'https://openvibe.network', origin: 'https://openvibe.my', path: '/api/health', count: 400 };

function parseArgs(argv) {
    const opts = { ...DEFAULTS };
    for (let i = 0; i < argv.length; i += 2) {
        const key = String(argv[i] || '').replace(/^--/, '');
        if (!(key in DEFAULTS) || argv[i + 1] === undefined) throw new Error(`unknown or empty option: ${argv[i]}`);
        opts[key] = key === 'count' ? Number(argv[i + 1]) : argv[i + 1];
    }
    if (!Number.isInteger(opts.count) || opts.count < 1) throw new Error('--count must be a whole number above 0');
    return opts;
}

async function burst(count, send) {
    return Promise.all(Array.from({ length: count }, async () => {
        try { return await send(); } catch (e) { return { error: e.message || String(e) }; }
    }));
}

function tally(results) {
    const out = {};
    for (const r of results) { const k = r.error ? 'no answer' : String(r.status); out[k] = (out[k] || 0) + 1; }
    return Object.entries(out).map(([k, n]) => `${k}×${n}`).join(', ');
}

async function checkPreflights({ base, origin, path, count, fetchImpl = fetch }) {
    const results = await burst(count, async () => {
        const r = await fetchImpl(base + path, { method: 'OPTIONS', headers: {
            Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization',
        } });
        await r.arrayBuffer();
        return { status: r.status };
    });
    const bad = results.filter((r) => r.error || r.status < 200 || r.status > 299);
    return { ok: bad.length === 0, summary: tally(results), bad: bad.length };
}

// Why one refused answer is not a readable 429; '' when it is.
function refusalProblem(r, origin) {
    if (r.error) return `no answer (${r.error})`;
    if (r.status !== 429) return `status ${r.status}, not 429`;
    // --origin is a first-party site (the app refuses another one's preflight), and its pages send credentials (the
    // Frame's account switcher): a browser reads such an answer only with the origin itself and credentials, never *.
    const allow = r.headers.get('access-control-allow-origin');
    if (allow !== origin) return `Access-Control-Allow-Origin is ${allow || 'missing'}, not ${origin}`;
    if (r.headers.get('access-control-allow-credentials') !== 'true') return 'no Access-Control-Allow-Credentials for the origin';
    if (!/^[1-9]\d*$/.test(r.headers.get('retry-after') || '')) return `Retry-After is ${r.headers.get('retry-after') || 'missing'}`;
    // A page on another origin cannot read Retry-After unless it is exposed (public/js/my/core.js waits for it).
    const exposed = (r.headers.get('access-control-expose-headers') || '').split(',').map((h) => h.trim().toLowerCase());
    if (!exposed.includes('retry-after')) return 'Retry-After is not in Access-Control-Expose-Headers, so the page cannot read it';
    if (!/json/.test(r.headers.get('content-type') || '')) return `content-type is ${r.headers.get('content-type') || 'missing'}`;
    let body = null;
    try { body = JSON.parse(r.body); } catch { /* reported below */ }
    if (!body || body.status !== 429 || !body.code) return 'the body is not a problem with status 429 and a code';
    return '';
}

async function checkRefusals({ base, origin, path, count, fetchImpl = fetch }) {
    const results = await burst(count, async () => {
        const r = await fetchImpl(base + path, { headers: { Origin: origin } });
        const ok = r.status >= 200 && r.status <= 299;
        const body = ok ? (await r.arrayBuffer(), '') : await r.text();
        return { status: r.status, headers: r.headers, body };
    });
    const refused = results.filter((r) => r.error || r.status < 200 || r.status > 299);
    const problems = refused.map((r) => refusalProblem(r, origin)).filter(Boolean);
    return { ok: problems.length === 0, reached: refused.length > 0, summary: tally(results), problems: [...new Set(problems)] };
}

async function main(argv, log = console.log, fetchImpl = fetch) {
    const opts = { ...parseArgs(argv), fetchImpl };
    log(`${opts.base}${opts.path} from ${opts.origin}, ${opts.count} at once`);
    const pre = await checkPreflights(opts);
    log(`${pre.ok ? 'ok  ' : 'FAIL'} preflights (${pre.summary})${pre.ok ? ': none counted' : `: ${pre.bad} refused or unanswered, the proxy still counts OPTIONS (check error.log for [emerg] after the reload)`}`);
    const ref = await checkRefusals(opts);
    if (!ref.reached) log(`??   refusals (${ref.summary}): the limit was not reached; raise --count`);
    else log(`${ref.ok ? 'ok  ' : 'FAIL'} refusals (${ref.summary})${ref.ok ? ': each a readable 429 with Retry-After' : `: ${ref.problems.join('; ')}`}`);
    if (!pre.ok || !ref.ok) return 1;
    return ref.reached ? 0 : 2;
}

module.exports = { parseArgs, checkPreflights, checkRefusals, refusalProblem, main };

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
