'use strict';
/**
 * The crawler behind the security suites (roadmap WS-R task 5): lists every route of the booted
 * Network (walking Express's router stack inside the server process, so a route added later is
 * crawled without anyone listing it), fills route parameters with seeded values, and requests each
 * path as several callers, reporting any response whose body or headers carry a value that caller
 * must never see. Not a test itself (no .test.js); used with test/helpers/boot-server.js.
 *
 * The server runs in a child process, so the route list comes from a preload (routeDumpPreload())
 * that wraps express's app.listen and writes the router stack to a file once the server listens; the
 * preload also refuses every TCP connection off loopback.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ACTIVITY_STREAM = '/api/v1/ai/activity/stream';

/** Transient connection errors worth one more try on an idempotent request (a pooled socket the server closed). */
const NET_RETRY = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT']);

/** The path an Express 4 layer is mounted at ('' for app-level middleware), or null when it is a pattern. */
function mountPath(layer) {
    if (!layer.regexp || layer.regexp.fast_slash) return '';
    let src = layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/i, '').replace(/\/\?\(\?=\/\|\$\)$/i, '');
    let i = 0;
    src = src.replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, () => `:${(layer.keys[i++] || {}).name || 'param'}`);
    src = src.replace(/\\\//g, '/').replace(/\\\./g, '.').replace(/\\-/g, '-');
    return /[\\^$()|[\]*+?]/.test(src) ? null : src;
}

/** Every route of an Express app: [{ path, methods }] ('_all' for mounted middleware with a path). */
function listAppRoutes(app) {
    const out = [];
    const walk = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) {
                const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
                for (const p of [].concat(layer.route.path)) if (typeof p === 'string') out.push({ path: prefix + p, methods });
            } else if (layer.handle && Array.isArray(layer.handle.stack)) {
                const mp = mountPath(layer);
                if (mp !== null) walk(layer.handle.stack, prefix + mp);
            } else {
                const mp = mountPath(layer);
                if (mp) out.push({ path: prefix + mp, methods: ['_all'] });
            }
        }
    };
    walk(app._router.stack, '');
    const seen = new Set();
    return out.filter((r) => { const k = `${r.methods.join(',')} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Source of a preload for the child server: once app.listen() is listening, writes the route list
 * (listAppRoutes) as JSON to process.env.OV_ROUTE_DUMP. Also keeps the process from reaching anything
 * but loopback (as boot-server's own guard does), whatever client library connects.
 */
function routeDumpPreload() {
    return `'use strict';
const path = require('path');
const express = require(${JSON.stringify(path.join(ROOT, 'node_modules', 'express'))});
const { listAppRoutes } = require(${JSON.stringify(__filename)});
const listen = express.application.listen;
express.application.listen = function (...args) {
    const app = this;
    const server = listen.apply(app, args);
    server.once('listening', () => {
        try { require('fs').writeFileSync(process.env.OV_ROUTE_DUMP, JSON.stringify(listAppRoutes(app))); } catch (e) { console.error('route dump failed', e.message); }
    });
    return server;
};
// Install the same test transport stubs used by the ordinary test runner.
require(${JSON.stringify(path.join(ROOT, 'test', 'helpers', 'notification-stubs.js'))});
`;
}

/** Writes the preload into `dir` and returns the env that loads it: { NODE_OPTIONS, OV_ROUTE_DUMP, OV_CONNECT_LOG } (every TCP connect is logged as 'host port'). */
function routeDumpEnv(dir) {
    const file = path.join(dir, 'route-dump-preload.js');
    fs.writeFileSync(file, routeDumpPreload());
    return { NODE_OPTIONS: `--require ${file}`, OV_ROUTE_DUMP: path.join(dir, 'routes.json'), OV_CONNECT_LOG: path.join(dir, 'connects.log') };
}

/** The route list the child wrote (waits briefly for it). */
async function readRoutes(dumpFile) {
    for (let i = 0; i < 50; i++) {
        try { return JSON.parse(fs.readFileSync(dumpFile, 'utf8')); } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    throw new Error('the server never wrote its route list');
}

/** Concrete paths for a template: candidate i of every parameter, for each i (no cross product). */
function expand(template, values) {
    const names = [];
    const t = `/${template.replace(/^\/+/, '')}`.replace(/\*/g, 'x').replace(/:([A-Za-z0-9_]+)\??(\([^)]*\))?/g, (m, n) => { names.push(n); return `:${n}`; });
    if (!names.length) return [t];
    const lists = names.map((n) => values(n));
    const width = Math.max(...lists.map((l) => l.length));
    const paths = new Set();
    for (let i = 0; i < width; i++) {
        let j = 0;
        paths.add(t.replace(/:([A-Za-z0-9_]+)/g, () => { const l = lists[j++]; return encodeURIComponent(String(l[Math.min(i, l.length - 1)])); }));
    }
    return [...paths];
}

/** Every path for `method` ('get', or a write method): each route expanded, also with `query` appended, plus `extra`. */
function pathsFor(routes, values, { method = 'get', query = '', extra = [] } = {}) {
    const paths = new Set();
    for (const r of routes) {
        if (!r.methods.includes(method) && !r.methods.includes('_all')) continue;
        for (const p of expand(r.path, values)) {
            paths.add(p);
            if (query && !p.includes('?')) paths.add(`${p}?${query}`);
        }
    }
    for (const p of extra) paths.add(p);
    return [...paths];
}

/** The forms of a secret worth looking for: as is, URL-encoded, base64 and base64url. Memoized: forms are a pure function of the value, and a crawl checks the same fixed secret set against thousands of responses. */
const formsCache = new Map();
function forms(value) {
    const v = String(value);
    let hit = formsCache.get(v);
    if (hit) return hit;
    const out = new Set([v, encodeURIComponent(v)]);
    if (v.length >= 12) {
        out.add(Buffer.from(v).toString('base64').replace(/=+$/, ''));
        out.add(Buffer.from(v).toString('base64url'));
    }
    hit = [...out];
    if (formsCache.size > 8192) formsCache.clear();
    formsCache.set(v, hit);
    return hit;
}

/**
 * A needle set prepared once for a whole crawl: each label's forms, plus one regex over an
 * 8-char prefix of every form. The prefix scan is only a gate: a leaked form always carries
 * its prefix, so no match anywhere means no leak, and any match falls through to the exact
 * per-form check in leaksPrepared (same hits, same order, as calling leaks per response).
 */
function prepareNeedles(needles) {
    const entries = [];
    const prefixes = new Set();
    for (const [label, value] of Object.entries(needles)) {
        if (!value) continue;
        const fs = forms(value);
        entries.push({ label, forms: fs });
        for (const f of fs) prefixes.add(f.slice(0, 8));
    }
    const re = prefixes.size ? new RegExp([...prefixes].map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')) : null;
    return { entries, re };
}

/** Which of a prepared needle set `res` carries: [{ label, where }]. */
function leaksPrepared(prep, res) {
    const found = [];
    if (!prep.entries.length) return found;
    const body = res.text || '';
    const h = res.headers;
    const headerText = [...(h && typeof h.entries === 'function' ? h.entries() : Object.entries(h || {}))].map(([k, v]) => `${k}: ${v}`).join('\n');
    if (prep.re && !prep.re.test(body) && !prep.re.test(headerText)) return found;
    for (const { label, forms: fs } of prep.entries) {
        for (const f of fs) {
            if (body && body.includes(f)) { found.push({ label, where: 'body' }); break; }
            if (headerText.includes(f)) { found.push({ label, where: 'headers' }); break; }
        }
    }
    return found;
}

/** Which of `needles` ({ label: value }) `text` + `headers` carry: [{ label, where }]. */
function leaks(res, needles) {
    return leaksPrepared(prepareNeedles(needles), res);
}

// Only the known public activity stream has a required event type and snapshot envelope.
function isActivityFrame(frame) {
    let event = '';
    const data = [];
    for (const line of frame.split(/\r\n|\r|\n/)) {
        const field = /^(event|data)(?:: ?(.*))?$/.exec(line);
        if (field?.[1] === 'event') event = field[2] || '';
        if (field?.[1] === 'data') data.push(field[2] || '');
    }
    if (event !== 'activity' || !data.length) return false;
    try {
        const snapshot = JSON.parse(data.join('\n'));
        return snapshot?.window_hours === 24 && snapshot.timezone === 'UTC'
            && typeof snapshot.as_of === 'string' && Array.isArray(snapshot.buckets);
    } catch { return false; }
}

/** One loopback request over the crawl's keep-alive agent; redirects are never followed (as with fetch + redirect:'manual'). */
function rawRequest(agent, urlObj, method, path, headers, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: urlObj.hostname, port: urlObj.port, path, method, headers, agent }, (res) => {
            const chunks = [];
            const activity = method === 'GET' && path === ACTIVITY_STREAM && res.statusCode === 200;
            let streamDeadline, activityFrame = false, finished = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                clearTimeout(streamDeadline);
                // IncomingMessage.headers drops duplicates for singleton fields.
                // Rebuild Fetch's header view from every field line on the wire.
                try {
                    const responseHeaders = new Headers();
                    for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
                    resolve({ status: res.statusCode, headers: responseHeaders, text: Buffer.concat(chunks).toString('utf8'), activityFrame });
                } catch (e) { reject(e); }
            };
            res.once('end', finish);
            res.once('error', (e) => { clearTimeout(streamDeadline); reject(e); });

            if (method !== 'GET' || !/^text\/event-stream\s*(?:;|$)/i.test(String(res.headers['content-type'] || '').trim())) {
                res.on('data', (c) => chunks.push(c));
                return;
            }

            // An SSE GET may never finish. Keep its status, every header, and the
            // opening data frame (or a bounded prefix for an idle/oversize stream)
            // in the same checks, then disconnect rather than occupying a worker.
            let remaining = 256 * 1024;
            let frame = '';
            const cancel = () => { finish(); res.destroy(); };
            streamDeadline = setTimeout(cancel, 2000);
            res.on('data', (chunk) => {
                const part = chunk.subarray(0, remaining);
                chunks.push(part);
                remaining -= part.length;
                frame += part.toString('latin1');
                for (let end; (end = /\n\r?\n|\r\r|\n\r(?!\n)/.exec(frame)); ) {
                    const event = frame.slice(0, end.index);
                    if (activity) {
                        activityFrame = isActivityFrame(event);
                        if (activityFrame) return cancel();
                    } else if (/(?:^|[\r\n])data(?=[:\r\n]|$)/.test(event)) return cancel();
                    frame = frame.slice(end.index + end[0].length);
                }
                if (!remaining) cancel();
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

/**
 * Requests every path as every caller ({ who: headers }) with `method` (and `body` for writes).
 * `needlesFor(who)` names what that caller must never see. Completeness also records `activityFrames` per caller.
 * Transport is one keep-alive HTTP agent for the whole crawl (not a fresh fetch per request);
 * needles are prepared once per caller. The request set, retry policy (GET only) and the
 * completeness failure below are unchanged.
 */
async function crawl(base, paths, people, needlesFor, { method = 'GET', body, concurrency = 8 } = {}) {
    const found = [];
    const statuses = {};
    const byPath = {}, activityFrames = {};
    let answered = 0;
    let rateLimited = 0, incompleteActivity = 0;
    let n = 0;
    const nextIp = () => { n++; return `198.19.${(n >> 8) & 255}.${n & 255}`; };   // the API limiter counts per address
    const urlObj = new URL(base);
    const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(concurrency * 2, 32) });
    // ONE pool for every caller: `concurrency` is the total in-flight cap, not
    // per caller (8 callers x 8 workers = 56 sockets made transport failures
    // silently shrink the crawl). Jobs are (caller, path) pairs; every shared
    // counter is mutated only synchronously between awaits.
    const jobs = [];
    for (const [who, headers] of Object.entries(people)) {
        const prep = prepareNeedles(needlesFor(who));
        for (const p of paths) jobs.push({ who, headers, prep, p });
    }
    const planned = jobs.length;
    let next = 0;
    try {
        await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
            while (next < jobs.length) {
                const { who, headers, prep, p } = jobs[next++];
                let h = { 'x-forwarded-for': nextIp(), ...headers };
                let b;
                if (body !== undefined) {
                    const isText = typeof body === 'string';
                    b = isText ? body : JSON.stringify(body);
                    const requestHeaders = new Headers(h);
                    if (!requestHeaders.has('content-type')) requestHeaders.set('content-type', isText ? 'text/plain;charset=UTF-8' : 'application/json');
                    if (b !== undefined && !requestHeaders.has('content-length')) requestHeaders.set('content-length', String(Buffer.byteLength(b)));
                    h = Object.fromEntries(requestHeaders);
                }
                // The server closes a pooled connection after its 5 s keep-alive. With test files in parallel a crawl can
                // outrun that between requests, and the pool then hands back a socket the server just closed
                // (status 0), which used to fail `answered` spuriously. Retry that race on a GET (no side effects); a write
                // stays single-shot so a retry can never duplicate it.
                const retriable = method === 'GET';
                let r;
                for (let attempt = 0; ; attempt++) {
                    try {
                        r = await rawRequest(agent, urlObj, method, p, h, b);
                        break;
                    } catch (e) {
                        if (!retriable || attempt >= 2 || !NET_RETRY.has(e?.code)) { r = { status: 0, text: '', headers: {} }; break; }
                        await new Promise((res) => setTimeout(res, 250));
                    }
                }
                // A 429 means the limiter short-circuited before the handler ran:
                // the route was NOT exercised, so it cannot count as a completed
                // check (CI must not pass on a shrunken crawl).
                const key = who + ' ' + method + ' ' + p;
                const expectActivity = method === 'GET' && p === ACTIVITY_STREAM && r.status === 200;
                if (expectActivity) activityFrames[key] = r.activityFrame === true;
                if (r.status === 429) rateLimited++;
                else if (expectActivity && !r.activityFrame) incompleteActivity++;
                else if (r.status) answered++;
                const cls = r.status ? `${String(r.status)[0]}xx` : 'none';
                statuses[cls] = (statuses[cls] || 0) + 1;
                byPath[key] = r.status;
                for (const l of leaksPrepared(prep, r)) found.push(`${who}: ${method} ${p} \u2192 ${r.status} carries ${l.label} in its ${l.where}`);
            }
        }));
    } finally {
        agent.destroy();
    }
    // An incomplete batch is missing coverage, never a pass: transport failures
    // (status 0), rate limits (429) and activity 200s without a complete frame all miss coverage.
    if (answered !== planned) throw new Error(`crawl incomplete: ${answered}/${planned} ${method} requests answered (${rateLimited} rate-limited 429, ${planned - answered - rateLimited - incompleteActivity} transport failures, ${incompleteActivity} incomplete activity frames — missing coverage)`);
    return { found, answered, statuses, byPath, activityFrames };
}

module.exports = { mountPath, listAppRoutes, routeDumpPreload, routeDumpEnv, readRoutes, expand, pathsFor, forms, leaks, crawl };
