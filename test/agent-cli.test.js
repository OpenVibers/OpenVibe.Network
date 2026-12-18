'use strict';
// OpenVibe.Network's agent discovery and command line (plan-seo-agents-1216, section 2): the agent descriptor names
// the network MCP server, /.well-known/mcp.json and /.well-known/mcp answer the shared network card, robots.txt greets
// agents, /llms.txt has one Command line block before Optional and /llms-full.txt keeps the recipes before the pages.
// The four published commands run against this loopback fixture.
//   node --import ./test/helpers/pg-preload.mjs test/agent-cli.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const pexec = promisify(execFile);
const { bootServer } = require('./helpers/boot-server');

(async () => {
    const srv = await bootServer();
    const EXPECTED = [
        `curl -fsS "https://openvibe.network/api/v1/stats?days=7" | jq '{window_days, accounts: .totals.accounts, sites: (.sites | length)}'`,
        `curl -fsS "https://openvibe.network/api/v1/stats/pageviews.csv?days=7" | head -3`,
        `curl -fsS -H "Accept: text/markdown" "https://openvibe.network/stats" | head -20`,
        `curl -fsS "https://openvibe.network/llms.txt" | grep -A 20 '^## Command line'`,
    ];
    const validateRecipe = (cmd, { allowlist = EXPECTED, base = srv.base } = {}) => {
        if (!allowlist.includes(cmd)) throw new Error('Refusing unpublished or altered command');
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('Refusing non-loopback fixture');
        const urls = [...cmd.matchAll(/https?:\/\/[^\s"']+/g)].map((m) => m[0]);
        if (!urls.length || urls.some((u) => !u.startsWith('https://openvibe.network/'))) {
            throw new Error('Refusing unexpected URL in recipe');
        }
        const local = cmd.replaceAll('https://openvibe.network', base);
        const localUrls = [...local.matchAll(/https?:\/\/[^\s"']+/g)].map((m) => m[0]);
        if (localUrls.some((u) => !u.startsWith(base + '/'))) throw new Error('Refusing recipe that leaves the loopback fixture');
        return local;
    };
    const runPublished = async (cmd) => {
        const local = validateRecipe(cmd);
        return (await pexec('bash', ['-c', local], { encoding: 'utf8', timeout: 15000 })).stdout;
    };
    const get = (pathname, headers = {}) => globalThis.fetch(srv.base + pathname, { headers, redirect: 'manual' }).then(async (res) => ({
        status: res.status, headers: res.headers, text: await res.text(),
    }));
    try {
        const agent = await get('/.well-known/agent.json');
        assert.strictEqual(agent.status, 200);
        const manifest = JSON.parse(agent.text);
        assert.strictEqual(manifest.id, 'network');
        assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' }, 'agent.json names the network MCP server');

        for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
            const mcp = await get(path);
            assert.strictEqual(mcp.status, 200, path);
            assert.match(mcp.headers.get('content-type') || '', /^application\/json/);
            assert.strictEqual(mcp.headers.get('cache-control'), 'public, max-age=3600');
            const card = JSON.parse(mcp.text);
            assert.strictEqual(card.site, 'openvibe.network');
            assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), path);
            assert.strictEqual(card.servers.filter((s) => s.url === 'https://openvibe.services/mcp').length, 1, 'the network server is listed once');
            assert.strictEqual(card.agentCard, 'https://openvibe.network/.well-known/agent.json');
            assert.strictEqual(card.llms, 'https://openvibe.network/llms.txt');
            assert.strictEqual(card.network_map, 'https://openvibe.network/llms.txt');
        }

        const robots = await get('/robots.txt');
        assert.strictEqual(robots.status, 200);
        assert.ok(robots.text.includes('# Hello, crawlers and AI agents'), 'robots.txt greets agents');
        assert.ok(robots.text.includes('Start at /llms.txt') && robots.text.includes('/.well-known/mcp.json') && robots.text.includes('https://openvibe.services/mcp'), 'robots.txt points to llms, MCP and the front door');

        const llms = await get('/llms.txt');
        assert.strictEqual(llms.status, 200);
        const text = llms.text;
        assert.strictEqual((text.match(/^## Command line$/gm) || []).length, 1, 'one Command line section');
        const cliAt = text.indexOf('## Command line');
        const optAt = text.indexOf('\n## Optional\n');
        assert.ok(cliAt > 0 && optAt > cliAt, 'Command line is before Optional');
        assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === optAt, 'Optional stays last');
        const cli = text.slice(cliAt, optAt);
        for (const recipe of [
            `curl -fsS "https://openvibe.network/api/v1/stats?days=7" | jq '{window_days, accounts: .totals.accounts, sites: (.sites | length)}'`,
            `curl -fsS "https://openvibe.network/api/v1/stats/pageviews.csv?days=7" | head -3`,
            `curl -fsS -H "Accept: text/markdown" "https://openvibe.network/stats" | head -20`,
            `curl -fsS "https://openvibe.network/llms.txt" | grep -A 20 '^## Command line'`,
        ]) assert.ok(cli.includes(recipe), `published recipe: ${recipe}`);
        for (const link of ['https://openvibe.network/.well-known/agent.json', 'https://openvibe.network/.well-known/mcp.json', 'https://openvibe.services/mcp', 'https://openvibe.services/docs/api/network.json', 'https://openvibe.network/agents', 'https://openvibe.network/llms.txt']) {
            assert.ok(cli.includes(link), `Command line links ${link}`);
        }

        const full = await get('/llms-full.txt');
        assert.strictEqual(full.status, 200);
        assert.ok(Buffer.byteLength(full.text) <= 512 * 1024, 'llms-full stays within its cap');
        assert.strictEqual((full.text.match(/^## Command line$/gm) || []).length, 1, 'one Command line section in llms-full');
        assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('\n## Pages\n'), 'recipes come before the pages');
        assert.ok(full.text.includes('curl -fsS "https://openvibe.network/api/v1/stats/pageviews.csv?days=7" | head -3'), 'llms-full carries the recipes');

        // Near the 512 KiB cap, the inserted Command line block and any truncation notice must still fit inside the cap.
        const render = require('../server/home/render');
        const cap = render.LLMS_FULL_MAX_BYTES;
        const baseOut = render.llmsFullTxt({ pageText: { '/': () => '' } });
        const pageSize = cap - Buffer.byteLength(baseOut) - 10;
        const near = render.llmsFullTxt({ pageText: { '/': () => 'x'.repeat(pageSize) } });
        assert.ok(Buffer.byteLength(near) <= cap, `llms-full stays within 512 KiB near the cap (${Buffer.byteLength(near)} > ${cap})`);
        assert.ok(Buffer.byteLength(near) > cap - 1000, 'the near-cap fixture fills the budget');
        assert.ok(near.includes('## Command line') && near.includes('x'.repeat(100)), 'both the page and the Command line block are present');
        // Exact UTF-8 fixtures around the cap, including a multi-byte page that triggers the truncation notice.
        let sawUtf8Page = false, sawTruncated = false;
        for (const n of [261100, 261200, 261300, 261340, 261350, 261360, 261370, 261400]) {
            const out = render.llmsFullTxt({ pageText: { '/': () => '\u00e9'.repeat(n), '/terms': () => 'x'.repeat(1000) } });
            assert.ok(Buffer.byteLength(out) <= cap, `UTF-8 near-cap fixture stays within 512 KiB (${n}: ${Buffer.byteLength(out)} > ${cap})`);
            assert.ok(out.includes('## Command line'), 'Command line stays in the UTF-8 near-cap fixture');
            if (out.includes('é'.repeat(100))) sawUtf8Page = true;
            if (out.includes('(truncated:')) sawTruncated = true;
        }
        assert.ok(sawUtf8Page, 'a UTF-8 near-cap fixture keeps its page text');
        assert.ok(sawTruncated, 'a UTF-8 near-cap fixture exercises the truncation notice');
        // The all-pages-fit boundary: every page, the fixed account-ID section and the Command line block fit exactly
        // inside the cap; one byte more truncates the pages and still stays inside the cap.
        const allFitBase = render.llmsFullTxt({ pageText: { '/': () => 'x', '/terms': () => 'x' } });
        const fitted = 'x'.repeat(cap - Buffer.byteLength(allFitBase) + 1);   // non-empty page text adds the two surrounding newlines
        const exact = render.llmsFullTxt({ pageText: { '/': () => fitted, '/terms': () => 'x' } });
        assert.strictEqual(Buffer.byteLength(exact), cap, `the all-pages-fit boundary lands exactly on the cap (${Buffer.byteLength(exact)} vs ${cap})`);
        assert.ok(!exact.includes('(truncated:') && exact.includes('## Your account ID') && exact.includes('## Command line'), 'all pages, the account-ID section and the Command line block fit at the boundary');
        const over = render.llmsFullTxt({ pageText: { '/': () => fitted + 'x', '/terms': () => 'x' } });
        assert.ok(Buffer.byteLength(over) <= cap, `one byte over the all-pages-fit boundary stays within the cap (${Buffer.byteLength(over)} > ${cap})`);
        assert.ok(over.includes('## Command line'), 'the Command line block survives the boundary truncation');

        // The whole fenced shell block must be exactly the allowlist, not just its curl lines.
        const fences = [...cli.matchAll(/```sh\n([\s\S]*?)\n```/g)];
        assert.strictEqual(fences.length, 1, 'one sh fenced block in Command line');
        const cmds = fences[0][1].split('\n');
        assert.deepStrictEqual(cmds, EXPECTED, 'the whole fenced block is the exact allowlist');
        assert.strictEqual((cli.match(/```/g) || []).length, 2, 'no extra fenced blocks');
        // Anything unpublished, altered, or pointing off the expected origin is refused before a shell runs.
        const sentinel = path.join(os.tmpdir(), `ov-network-agent-cli-${process.pid}-${Date.now()}`);
        await assert.rejects(() => runPublished(`touch ${sentinel}`), /Refusing unpublished or altered command/);
        await assert.rejects(() => runPublished(EXPECTED[0] + ` ; touch ${sentinel}`), /Refusing unpublished or altered command/);
        await assert.rejects(() => runPublished(`curl -fsS "https://evil.example/x" | jq .`), /Refusing unpublished or altered command/);
        await assert.rejects(
            async () => validateRecipe(`curl -fsS "https://evil.example/x" | jq .`, { allowlist: [`curl -fsS "https://evil.example/x" | jq .`] }),
            /Refusing unexpected URL in recipe/,
        );
        await assert.rejects(async () => validateRecipe(EXPECTED[0], { base: 'https://openvibe.network' }), /Refusing non-loopback fixture/);
        assert.strictEqual(fs.existsSync(sentinel), false, 'refused recipes never executed');
        const run = runPublished;

        const statsOut = await run(cmds[0]);
        const api = JSON.parse((await get('/api/v1/stats?days=7')).text);
        assert.deepStrictEqual(JSON.parse(statsOut), { window_days: api.window_days, accounts: api.totals ? api.totals.accounts : null, sites: (api.sites || []).length }, 'stats jq recipe matches the fixture answer');
        assert.strictEqual(api.window_days, 7);

        const csvOut = await run(cmds[1]);
        assert.strictEqual(csvOut.split('\n')[0], 'day,site,pageviews', 'CSV recipe prints the header');

        const mdOut = await run(cmds[2]);
        assert.ok(/^#\s/m.test(mdOut) && mdOut.includes('OpenVibe'), 'Markdown twin recipe prints the stats page as Markdown');
        assert.ok(!/<html[\s>]/i.test(mdOut), 'never the HTML page');

        const llmsOut = await run(cmds[3]);
        assert.ok(llmsOut.includes('## Command line') && llmsOut.includes('api/v1/stats?days=7') && llmsOut.includes('.well-known/agent.json'), 'llms recipe prints the Command line block');

        console.log('agent cli: descriptor MCP, discovery card, robots greeting, command line recipes on fixture');
    } finally {
        await srv.stop();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
