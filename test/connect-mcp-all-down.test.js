'use strict';
// /mcp/all with one public server down (server/connect/mcp-all.js): a search answers from the other tools at once and
// the server is asked again in about a minute, not on every search, script and call; the list it gave before is kept
// meanwhile, and once it answers again its tools come back. Searches that come while it is being asked share that one ask.
//   node test/connect-mcp-all-down.test.js
const assert = require('assert');
const { createCodeMode } = require('../server/connect/mcp-all');

(async () => {
    let clock = 1_000_000;
    let up = true;
    const asked = [];
    const fetchImpl = async (url, opts) => {
        const j = JSON.parse(opts.body);
        asked.push(j.method);
        if (!up) throw new Error('timed out');
        const result = j.method === 'tools/list'
            ? { tools: [{ name: 'convert_units', description: 'Convert a value between units', inputSchema: { type: 'object' } }] }
            : { content: [{ type: 'text', text: '"done"' }] };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const mode = createCodeMode({ servers: [{ prefix: 'tools', url: 'https://openvibe.tools/mcp' }], fetchImpl, now: () => clock, log: { warn() {} } });
    const own = { list: async () => [{ name: 'mine.read', description: 'read my notes', inputSchema: { type: 'object' } }], call: async () => ({ content: [{ type: 'text', text: '"mine"' }] }) };
    const search = async (query) => {
        const r = await mode.call(null, { name: 'search', arguments: { query } }, own);
        return r.content[0].text;
    };
    const lists = () => asked.filter((m) => m === 'tools/list').length;
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log('  ✓', name); } catch (e) { failures++; console.log('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')); } };

    await check('a server that is down is asked once, then again after about a minute', async () => {
        up = false;
        assert.match(await search('notes'), /mine_read/, 'the person\'s own tools still answer');
        assert.strictEqual(lists(), 1);
        await search('notes');
        await mode.call(null, { name: 'execute', arguments: { code: 'return await tools["mine.read"]({})' } }, own);
        clock += 30_000;
        await search('convert');
        assert.strictEqual(lists(), 1, 'no second ask within the minute');
        clock += 31_000;
        await search('convert');
        assert.strictEqual(lists(), 2, 'asked again after a minute');
    });
    await check('once it answers again its tools come back, and are kept ten minutes', async () => {
        up = true;
        clock += 61_000;
        assert.match(await search('convert units'), /convert_units/);
        const n = lists();
        clock += 9 * 60_000;
        await search('convert units');
        assert.strictEqual(lists(), n);
    });
    await check('when it goes down later, the list it gave is kept and it is asked again in a minute', async () => {
        up = false;
        clock += 2 * 60_000;   // the list is older than ten minutes now
        const n = lists();
        assert.match(await search('convert units'), /convert_units/, 'the old list still answers');
        assert.strictEqual(lists(), n + 1);
        clock += 20_000;
        assert.match(await search('convert units'), /convert_units/);
        assert.strictEqual(lists(), n + 1, 'not asked again within the minute');
        clock += 41_000;
        await search('convert units');
        assert.strictEqual(lists(), n + 2);
    });
    await check('two searches at once while the server is slow ask it once', async () => {
        clock += 11 * 60_000;
        up = true;
        let release;
        const slow = new Promise((r) => { release = r; });
        const before = lists();
        const held = createCodeMode({ servers: [{ prefix: 'tools', url: 'https://openvibe.tools/mcp' }], now: () => clock, log: { warn() {} },
            fetchImpl: async (url, opts) => { await slow; return fetchImpl(url, opts); } });
        const both = Promise.all([0, 1].map(() => held.call(null, { name: 'search', arguments: { query: 'convert' } }, own)));
        await new Promise((r) => setTimeout(r, 20));
        release();
        const answers = await both;
        assert.strictEqual(lists() - before, 1, 'one tools/list for both');
        for (const a of answers) assert.match(a.content[0].text, /convert_units/);
    });
    if (failures) { console.error(`mcp/all with a server down: ${failures} failed`); process.exit(1); }
    console.log('mcp/all with a server down: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
