'use strict';
// openvibe.network/privacy lists the AI companies from OpenVibe.AI's GET /api/v1/ai-companies (server/privacy/
// ai-companies.js): read on the server, kept for an hour, the last good list when AI does not answer, one line per
// company with its `says` sentence, source links and check day; off unless NETWORK_PRIVACY_AI_COMPANIES=1.
//   node test/privacy-ai-companies.test.js
const assert = require('assert');
const http = require('http');
const { createAiCompanies, render, insert, cacheControl, MAX_BYTES } = require('../server/privacy/ai-companies');

const ANTHROPIC = {
    id: 'anthropic', company: 'Anthropic', label: 'private', says: 'Keeps what you send for 30 days, and does not train on it.',
    uses: ['chat and writing'], models: ['Claude'],
    keeps: { answer: 'yes', days: 30, source: 'https://privacy.anthropic.com/retention' },
    trains: { answer: 'no', source: 'https://privacy.anthropic.com/retention' },
    region: null, wording: null, policy_url: 'https://www.anthropic.com/legal/commercial-terms', checked_on: '2026-12-23',
};
const UNKNOWN = { id: 'x-ai', company: 'xAI <b>', says: "We don't know if it keeps what you send or trains on it.", keeps: { answer: 'unknown', source: null }, trains: { answer: 'unknown', source: null }, policy_url: null, checked_on: null };
const quiet = { warn() {} };

function stubFetch() {
    const f = async (url, opts) => {
        f.calls.push(url);
        const next = f.answers.shift() || f.fallback;
        if (next.hang) {
            return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
        }
        if (next.held) await next.held;   // answered only when the test lets it (a read under way)
        if (next.throws) throw new Error('ECONNREFUSED');
        return { status: next.status || 200, text: async () => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body)) };
    };
    f.calls = []; f.answers = []; f.fallback = { status: 503, body: { type: 'ai.companies_unavailable' } };
    return f;
}

async function units() {
    let t = Date.UTC(2026, 11, 23, 12);
    const now = () => t;
    const fetchImpl = stubFetch();
    const list = createAiCompanies({ aiUrl: 'http://ai.test/', fetchImpl, now, log: quiet, timeoutMs: 200 });

    // AI silent from the start: the page says it could not be read, never that there is no company.
    fetchImpl.answers.push({ status: 503, body: { type: 'ai.companies_unavailable' } });
    let got = await list.get();
    assert.strictEqual(got.companies, null);
    assert.strictEqual(fetchImpl.calls[0], 'http://ai.test/api/v1/ai-companies');
    let html = render(got);
    assert.match(html, /could not be loaded just now/);
    assert.doesNotMatch(html, /no site sends work/i);
    // Not asked again on every page view: a failed read waits a minute.
    await list.get();
    assert.strictEqual(fetchImpl.calls.length, 1, 'a failed read is not tried again within the minute');

    // Two page views at once after the minute: one read, both get the list.
    t += 61_000;
    fetchImpl.answers.push({ body: { companies: [ANTHROPIC, UNKNOWN], count: 2 } });
    const [a, b] = await Promise.all([list.get(), list.get()]);
    assert.strictEqual(fetchImpl.calls.length, 2, 'two views at once make one read');
    assert.deepStrictEqual(a.companies, b.companies);
    assert.strictEqual(a.companies.length, 2);
    html = render(a);
    assert.match(html, /<b>Anthropic<\/b>: Keeps what you send for 30 days, and does not train on it\./);
    assert.match(html, /<a href="https:\/\/www\.anthropic\.com\/legal\/commercial-terms" rel="noopener">anthropic\.com<\/a> <a href="https:\/\/privacy\.anthropic\.com\/retention" rel="noopener">privacy\.anthropic\.com<\/a>/, 'each source once, named by its site');
    assert.match(html, /Checked <time datetime="2026-12-23">December 23, 2026<\/time>/);
    assert.match(html, /<b>xAI &lt;b&gt;<\/b>: We don&#39;t know if it keeps what you send or trains on it\..*No source yet.*Not checked yet/);
    assert.doesNotMatch(html, /could not be loaded/);

    // Kept for an hour: no read before it is up.
    t += 59 * 60_000;
    await list.get();
    assert.strictEqual(fetchImpl.calls.length, 2, 'the list is kept for an hour');

    // After the hour AI answers 503, then garbage, then a line without its sentence, then times out: the last good
    // list stays each time, with the day it is from.
    t += 2 * 60_000;
    for (const bad of [{ status: 503, body: {} }, { body: '<html>Bad gateway</html>' }, { body: { companies: [ANTHROPIC, { company: 'Google' }] } }, { body: { error: 'x' } }, { throws: true }, { hang: true }]) {
        fetchImpl.answers.push(bad);
        const before = fetchImpl.calls.length;
        await list.get();
        await list.refresh();
        got = await list.get();
        assert.ok(fetchImpl.calls.length > before, `asked again (${JSON.stringify(bad).slice(0, 40)})`);
        assert.strictEqual(got.companies.length, 2, `the last good list stays (${JSON.stringify(bad).slice(0, 40)})`);
        html = render(got);
        assert.match(html, /<b>Anthropic<\/b>/);
        assert.match(html, /This list is from <time datetime="2026-12-23T12:01:01.000Z">December 23, 2026<\/time>: it could not be loaded again since\./);
        t += 61_000;
    }

    // AI answers again: the new list, no old-list note; a company it no longer lists is gone.
    fetchImpl.answers.push({ body: { companies: [ANTHROPIC], count: 1 } });
    await list.refresh();
    got = await list.get();
    assert.deepStrictEqual(got.companies.map((c) => c.company), ['Anthropic']);
    assert.doesNotMatch(render(got), /This list is from/);

    // A source that is not https never becomes a link.
    fetchImpl.answers.push({ body: { companies: [{ ...ANTHROPIC, policy_url: 'javascript:alert(1)', keeps: { source: 'http://plain.example/' }, trains: { source: null } }] } });
    t += 61 * 60_000;
    await list.get();
    await list.refresh();
    html = render(await list.get());
    assert.doesNotMatch(html, /javascript:|http:\/\/plain/);
    assert.match(html, /No source yet/);

    // An empty 200 is AI saying nobody, and the page says so.
    fetchImpl.answers.push({ body: { companies: [], count: 0 } });
    t += 61 * 60_000;
    await list.get();
    await list.refresh();
    got = await list.get();
    assert.match(render(got), /Right now no site sends work to an AI company\./);
    assert.strictEqual(cacheControl(got), 'public, max-age=300');

    // That empty list's hour runs out and AI answers 503: while the read is under way and after it failed, the page
    // says only what the last good check found, on its day, never "right now no site", and is not cached.
    const emptyAt = got.at;
    const emptyDay = `The last successful check listed no companies (<time datetime="${new Date(emptyAt).toISOString()}">${new Date(emptyAt).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })}</time>).`;
    const onlyDated = (view, when) => {
        html = render(view);
        assert.ok(html.includes(emptyDay), `${when}: the dated result (${html})`);
        assert.doesNotMatch(html, /no site sends work|Right now|could not be loaded just now|<ul/i, `${when}: nothing but the dated result`);
        assert.strictEqual(cacheControl(view), 'no-cache', `${when}: not cached`);
    };
    let letGo;
    fetchImpl.answers.push({ status: 503, body: {}, held: new Promise((r) => { letGo = r; }) });
    t += 61 * 60_000;
    const callsBefore = fetchImpl.calls.length;
    got = await list.get();
    assert.strictEqual(fetchImpl.calls.length, callsBefore + 1, 'the expired list is read again');
    assert.deepStrictEqual(got.companies, []);
    onlyDated(got, 'during the read');
    letGo();
    await list.refresh();
    got = await list.get();
    assert.ok(got.failedAt > got.at, 'the read failed');
    assert.strictEqual(fetchImpl.calls.length, callsBefore + 1, 'not asked again within the minute');
    onlyDated(got, 'after the 503');
    t += 61_000;
    await list.get();
    await list.refresh();
    got = await list.get();
    assert.strictEqual(fetchImpl.calls.length, callsBefore + 2, 'asked again after the minute');
    onlyDated(got, 'the outage goes on');
    // AI answers the empty list again: fresh, so "right now" is true again.
    fetchImpl.answers.push({ body: { companies: [], count: 0 } });
    t += 61_000;
    await list.get();
    await list.refresh();
    got = await list.get();
    assert.match(render(got), /Right now no site sends work to an AI company\./);
    assert.doesNotMatch(render(got), /last successful check/);
    console.log('ai companies: kept an hour, one read at a time, the last good list when AI fails, never "nobody" for a failure or an old empty list');
}

// A huge answer is refused while it is read, not after it is held: the cap is on what is read off the wire.
async function huge() {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const endless = () => new Response(new ReadableStream({
        pull(c) { if (pulled >= 64 * 1024 * 1024) return c.close(); pulled += chunk.length; c.enqueue(chunk); },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    let list = createAiCompanies({ aiUrl: 'http://ai.test', fetchImpl: async () => endless(), log: quiet });
    let got = await list.get();
    assert.strictEqual(got.companies, null, 'a 64 MB answer is a failed read');
    // The stream itself queues a chunk or two ahead of the reader; the old read took all 64 MB.
    assert.ok(pulled <= MAX_BYTES + 4 * chunk.length, `read no further than the cap (read ${pulled} bytes)`);

    // A declared length over the cap is not read at all.
    pulled = 0;
    const declared = () => new Response(new ReadableStream({ pull(c) { pulled += chunk.length; c.enqueue(chunk); } }),
        { status: 200, headers: { 'content-length': String(MAX_BYTES + 1) } });
    list = createAiCompanies({ aiUrl: 'http://ai.test', fetchImpl: async () => declared(), log: quiet });
    got = await list.get();
    assert.strictEqual(got.companies, null);
    assert.ok(pulled <= chunk.length, 'a declared length over the cap is refused before its body is read');

    // A list under the cap that arrives in pieces, one character split between two of them, is read whole.
    const bytes = Buffer.from(JSON.stringify({ companies: [{ ...ANTHROPIC, company: 'Ünïcode AI' }], count: 1 }));
    const split = bytes.indexOf(Buffer.from('Ü')) + 1;
    const pieces = [bytes.subarray(0, split), bytes.subarray(split)];
    list = createAiCompanies({ aiUrl: 'http://ai.test', fetchImpl: async () => new Response(new ReadableStream({ pull(c) { const p = pieces.shift(); if (p) c.enqueue(new Uint8Array(p)); else c.close(); } }), { status: 200 }), log: quiet });
    got = await list.get();
    assert.deepStrictEqual(got.companies.map((c) => c.company), ['Ünïcode AI']);
    console.log('ai companies: an answer over the cap is refused as it is read, never held whole');
}

function insertion() {
    const page = '<nav class="ov-legal-toc"><ol><li><a href="#s4">What we collect</a></li><li><a href="#s9">Who we share with</a></li><li><a href="#s10">How long</a></li></ol></nav>\n'
        + '<section><h2 id="s9">Who we share with</h2><p>OVH…</p></section>\n<section><h2 id="s10">How long</h2></section>\n<nav class="ov-legal-more"></nav>';
    const out = insert(page, '<p>LIST</p>');
    assert.ok(out.indexOf('<section><h2 id="ai-companies">AI companies</h2><p>LIST</p></section>') > out.indexOf('<p>OVH…</p></section>'));
    assert.ok(out.indexOf('id="ai-companies"') < out.indexOf('<h2 id="s10">'), 'right after Who we share with');
    assert.match(out, /<li><a href="#s9">Who we share with<\/a><\/li><li><a href="#ai-companies">AI companies<\/a><\/li><li><a href="#s10">/);
    const plain = insert('<article><nav class="ov-legal-more"></nav></article>', '<p>LIST costs $5 $& $1</p>');
    assert.match(plain, /<p>LIST costs \$5 \$& \$1<\/p><\/section>\n<nav class="ov-legal-more">/, 'without that section, before the other policies, word for word');
    assert.ok(insert(page, '<p>$&</p>').includes('<p>$&</p>'), 'a $ in a sentence stays as it is');
}

async function page() {
    let answer = { status: 200, body: { companies: [ANTHROPIC], count: 1 } };
    let hits = 0;
    const ai = http.createServer((req, res) => {
        hits += 1;
        assert.strictEqual(req.url, '/api/v1/ai-companies');
        res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    const { bootServer } = require('./helpers/boot-server');
    const srv = await bootServer({ env: { OV_AI_INTERNAL_URL: `http://127.0.0.1:${ai.address().port}` } });
    const get = async (p) => { const r = await fetch(srv.base + p); return { status: r.status, cache: r.headers.get('cache-control'), body: await r.text() }; };
    try {
        // Off by default: the page is as before and AI is never asked.
        delete process.env.NETWORK_PRIVACY_AI_COMPANIES;
        let r = await get('/privacy');
        assert.strictEqual(r.status, 200);
        assert.doesNotMatch(r.body, /id="ai-companies"/);
        assert.strictEqual(hits, 0, 'off: AI is not asked');

        process.env.NETWORK_PRIVACY_AI_COMPANIES = '1';
        r = await get('/privacy');
        assert.strictEqual(r.status, 200);
        assert.match(r.body, /<h2 id="ai-companies">AI companies<\/h2>/);
        assert.match(r.body, /<b>Anthropic<\/b>: Keeps what you send for 30 days, and does not train on it\./);
        assert.match(r.body, /href="#ai-companies"/, 'in the table of contents');
        assert.match(r.body, /OpenVibeNavbar\.init\(\{links:/, 'the page keeps its navbar links');
        assert.strictEqual(r.cache, 'public, max-age=300');
        // Kept: AI silent now, the page still lists the company and AI was asked once.
        answer = { status: 503, body: {} };
        r = await get('/privacy');
        assert.match(r.body, /<b>Anthropic<\/b>/);
        assert.strictEqual(hits, 1, 'one read for the hour');
        r = await get('/privacy/');
        if (r.status === 200) assert.match(r.body, /id="ai-companies"/, '/privacy/ is the same page');
        // Only /privacy carries it.
        r = await get('/terms');
        assert.doesNotMatch(r.body, /id="ai-companies"/);
        assert.strictEqual(hits, 1);
        console.log('privacy page: the AI companies section when switched on, nothing when off');
    } catch (err) {
        console.error(srv.logs ? srv.logs() : '');
        throw err;
    } finally {
        delete process.env.NETWORK_PRIVACY_AI_COMPANIES;
        await srv.stop();
        ai.close();
    }
}

// A read that never settles must fail this file, not end it quietly with 0 (the read's timeout timer does not keep
// the process alive by itself).
process.exitCode = 1;
const keepAlive = setInterval(() => {}, 1000);
(async () => {
    await units();
    await huge();
    insertion();
    await page();
})().then(() => { clearInterval(keepAlive); process.exit(0); }).catch((err) => { console.error(err); process.exit(1); });
