'use strict';
/**
 * /agents, the network's front door for AI agents (12-17, M19): every crawl site grouped, from its own
 * agent.json where it answers (timeout + hourly cache), listed plainly when it does not; the network
 * MCP tools live; the five recipes with their exact calls. No network here: the fetcher is faked.
 *
 *   node test/agents-page.test.js
 */
const assert = require('assert');
const page = require('../server/agents/page');

let calls = 0;
const fakeFetch = async (url, init) => {
    calls++;
    const u = String(url);
    if (u === 'https://openvibe.services/mcp') {
        assert.strictEqual(JSON.parse(init.body).method, 'tools/list');
        return { ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result: { tools: [
            { name: 'network.status', description: 'Open stats for the whole network\nsecond line ignored' },
        ] } }) };
    }
    if (u === 'https://openvibe.live/.well-known/agent.json') {
        return { ok: true, json: async () => ({ name: 'OpenVibe.Live', purpose: 'Watch people stream, live.', mcp: 'https://openvibe.live/mcp' }) };
    }
    if (u === 'https://openvibe.wiki/.well-known/agent.json') {
        return { ok: true, json: async () => ({ name: 'OpenVibe.Wiki', purpose: 'Wikis with cited sources.' }) };
    }
    throw new Error('down');
};

(async () => {
    page.resetCache();
    let t = 1_700_000_000_000;
    const now = () => t;
    const data = await page.gather({ fetchImpl: fakeFetch, now });
    const live = data.sites.find((s) => s.id === 'live');
    const wiki = data.sites.find((s) => s.id === 'wiki');
    const down = data.sites.find((s) => s.id === 'news');
    assert.strictEqual(live.down, false);
    assert.strictEqual(live.purpose, 'Watch people stream, live.', 'the purpose is the site\'s own agent.json words');
    assert.strictEqual(live.mcp, 'https://openvibe.live/mcp');
    assert.strictEqual(wiki.mcp, '', 'no mcp field, no MCP server claimed');
    assert.strictEqual(down.down, true, 'a site that does not answer is listed plainly');
    assert.ok(down.purpose.length > 0, 'a down site still carries its crawl description');
    assert.strictEqual(data.mcp.ok, true);
    assert.deepStrictEqual(data.mcp.tools, [{ name: 'network.status', description: 'Open stats for the whole network' }]);
    const afterFirst = calls;
    const again = await page.gather({ fetchImpl: fakeFetch, now });
    assert.strictEqual(again, data, 'within the hour the snapshot is served from cache');
    assert.strictEqual(calls, afterFirst, 'no refetch inside the hour');
    t += page.TTL_MS + 1;
    await page.gather({ fetchImpl: fakeFetch, now });
    assert.ok(calls > afterFirst, 'after the hour it gathers again');

    assert.strictEqual(page.mcpUrl('https://x/mcp'), 'https://x/mcp');
    assert.strictEqual(page.mcpUrl({ url: 'https://x/mcp' }), 'https://x/mcp');
    assert.strictEqual(page.mcpUrl({ server: 'https://x/mcp' }), 'https://x/mcp');
    assert.strictEqual(page.mcpUrl(null), '');
    assert.strictEqual(page.mcpUrl('http://x/mcp'), '', 'MCP endpoints must be absolute HTTPS');
    assert.strictEqual(page.mcpUrl('javascript:alert(1)'), '', 'non-HTTPS MCP endpoints are dropped');

    const html = page.render({ releaseId: 'test', data });
    for (const needle of [
        'Watch &amp; stream', 'Watch people stream, live.', 'https://openvibe.live/mcp',
        'Not answering right now', 'network.status',
        'https://openvibe.live/api/streams', '/api/chat/ai/user/', '/api/chat/ai/global',
        'https://openvibe.tools/api/v1/tools?q=base64', '/api/v1/tools/base64/run',
        'https://openvibe.wiki/index.md',
        'https://openvibe.community/api/v1/spaces/', 'X-OV-Origin: agent', 'via &lt;agent name&gt;', 'https://openvibe.community/llms.txt',
        '/api/streams/channel/', '/follow',
        '"@type":"WebPage"', '"@type":"ItemList"',
    ]) assert.ok(html.includes(needle), `page carries: ${needle}`);

    // JSON-LD text comes from other sites' agent.json, so it must never close the script element (12-17).
    const evil = JSON.parse(JSON.stringify(data));
    evil.sites[0].purpose = '</script><script>alert(1)</script>';
    const evilHtml = page.render({ releaseId: 'test', data: evil });
    assert.ok(!evilHtml.includes('</script><script>alert(1)'), 'site text cannot break out of the JSON-LD script');
    assert.ok(evilHtml.includes('\\u003c/script>'), 'the < in site text is unicode-escaped in JSON-LD');

    page.resetCache();
    const rendered = await page.renderPage({ releaseId: 'test', fetchImpl: fakeFetch, now });
    assert.ok(rendered.includes('For AI agents') === false, 'title is not the footer label');
    assert.ok(rendered.includes('<title>OpenVibe, for AI agents') || rendered.includes('OpenVibe, for AI agents'), 'renderPage gathers and renders');
    assert.ok(rendered.includes('Recipes'), 'recipes section present end to end');

    const blocked = page.createGuardedTransport();
    await assert.rejects(blocked('https://localhost/.well-known/agent.json', { timeoutMs: 80 }), /public host|EGRESS/i);
    const stalled = page.createGuardedTransport({ lookup: () => {} });
    await assert.rejects(stalled('https://example.com/.well-known/agent.json', { timeoutMs: 40 }), (e) => e.code === 'ETIMEDOUT');
    const { EventEmitter } = require('events');
    let respondRedirect;
    const redirectTransport = page.createGuardedTransport({ request: (_u, _o, cb) => {
        respondRedirect = cb;
        const fakeReq = new EventEmitter(); fakeReq.write = () => {}; fakeReq.end = () => {}; fakeReq.destroy = () => {};
        return fakeReq;
    } });
    const redirected = redirectTransport('https://example.com/.well-known/agent.json', { timeoutMs: 1000 });
    let destroyed = false;
    respondRedirect({ statusCode: 302, destroy: () => { destroyed = true; }, on: () => {} });
    await assert.rejects(redirected, /redirect refused/);
    assert.strictEqual(destroyed, true, 'a refused redirect must destroy the response instead of draining it');
    console.log('agents page: grouped sites, plain down rows, hourly cache, recipes and MCP tools');
})().catch((e) => { console.error(e); process.exit(1); });
