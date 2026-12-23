'use strict';
// The admin's "Term requests" tab (plan-link-graph-1218 piece 2 remainder: admin review): staff see the open
// concept requests from POST /api/v1/terms/request, most asked first, and answer one with the OpenVibe page that
// now covers it (POST /api/v1/terms/requests/done, staff only). Names are people's words, so they are escaped.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const html = read('public/admin.html');
assert.ok(html.includes(`onclick="showTab('term-requests',this)"`), 'a tab for term requests');
assert.ok(html.includes('id="sec-term-requests"') && html.includes('id="term-requests-content"'), 'its section');
assert.ok(html.includes('<script src="/js/admin/term-requests.js" defer></script>'), 'its script');
assert.ok(/'term-requests':\s*\(\)\s*=>\s*loadTermRequests\(\)/.test(read('public/js/admin/boot.js')), 'the tab has its loader');

// A small DOM: writing the list's HTML replaces the row inputs with new ones carrying the rendered values, the
// way a browser does, so a draft only survives a re-render if the script carried it over.
const unesc = (v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const els = {};
let contentHtml = '';
els['term-requests-content'] = {
    get innerHTML() { return contentHtml; },
    set innerHTML(v) {
        contentHtml = v;
        for (const id of Object.keys(els)) if (id.startsWith('tr-')) delete els[id];
        for (const m of v.matchAll(/<input\b[^>]*\bid="([^"]+)"[^>]*\bvalue="([^"]*)"/g)) els[m[1]] = { value: unesc(m[2]) };
    },
};
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const calls = [];
const toasts = [];
let answer = null;
const ctx = {
    document: { getElementById: (id) => els[id] || null },
    window: {},
    console,
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    timeAgo: () => '2h ago',
    toast: (m, k) => toasts.push([m, k]),
    api: async (p, opts) => { calls.push([p, opts || null]); if (typeof answer === 'function') return answer(p, opts); return answer; },
};
vm.createContext(ctx);
vm.runInContext(read('public/js/admin/term-requests.js'), ctx);

(async () => {
    answer = { requests: [
        { name: 'Tailscale <Funnel>', count: 4, first_at: '2026-12-18 10:00:00', last_at: '2026-12-19 10:00:00' },
        { name: 'Cloudflare Tunnel', count: 2, first_at: '2026-12-18 11:00:00', last_at: '2026-12-18 12:00:00' },
    ] };
    await ctx.loadTermRequests();
    els['tr-url-0'].value = 'https://openvibe.wiki/tailscale-funnel';
    els['tr-summary-0'].value = 'Publish a local port to the web';
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls[0])), ['/api/v1/terms/requests?limit=100', { cache: 'no-store' }], 'the open requests, most asked first, never served from cache');
    const out = els['term-requests-content'].innerHTML;
    assert.ok(out.includes('Tailscale &lt;Funnel&gt;') && !out.includes('Tailscale <Funnel>'), 'names are escaped');
    assert.ok(out.includes('<td>4</td>'), 'the ask count shows');
    assert.ok(out.includes('id="tr-url-0"') && out.includes('id="tr-summary-0"'), 'each row takes the answering page');
    assert.ok(out.includes('answerTermRequest(0)'), 'each row can be answered');

    await ctx.answerTermRequest(0);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls[1])), ['/api/v1/terms/requests/done', { method: 'POST', body: { name: 'Tailscale <Funnel>', url: 'https://openvibe.wiki/tailscale-funnel', summary: 'Publish a local port to the web' } }], 'answering posts the page to the staff endpoint');
    assert.ok(toasts.some(([m, k]) => k === 'success' && m.includes('Tailscale <Funnel>')), 'the answer is confirmed');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(calls[2])), ['/api/v1/terms/requests?limit=100', { cache: 'no-store' }], 'the list reloads after answering');

    // Unsaved drafts on other rows survive the refresh an answer triggers.
    els['tr-url-0'].value = 'https://openvibe.wiki/tailscale-funnel';
    els['tr-url-1'].value = 'https://openvibe.wiki/cloudflare-tunnel';
    els['tr-summary-1'].value = 'Tunnel a local service';
    await ctx.answerTermRequest(0);
    const afterAnswer = els['term-requests-content'].innerHTML;
    assert.ok(afterAnswer.includes('value="https://openvibe.wiki/cloudflare-tunnel"'), 'row 1 URL draft preserved across the refresh');
    assert.ok(afterAnswer.includes('value="Tunnel a local service"'), 'row 1 summary draft preserved across the refresh');

    // A conflict (already answered elsewhere) is reported as one and refreshes to current data.
    const beforeConflict = calls.length;
    answer = () => { const e = new Error('already answered'); e.status = 409; throw e; };
    await ctx.answerTermRequest(0);
    assert.ok(toasts.some(([m, k]) => k === 'error' && m.includes('already answered')), 'the conflict is reported');
    assert.ok(calls.slice(beforeConflict).some(([p]) => String(p).includes('/api/v1/terms/requests?')), 'the list refreshes after a conflict');

    const X = { name: 'Tailscale Funnel', count: 4, first_at: '2026-12-18 10:00:00', last_at: '2026-12-19 10:00:00' };
    const Y = { name: 'Cloudflare Tunnel', count: 2, first_at: '2026-12-18 11:00:00', last_at: '2026-12-18 12:00:00' };
    const Z = { name: 'Reverse Proxy', count: 1, first_at: '2026-12-18 11:00:00', last_at: '2026-12-18 12:00:00' };
    const shown = () => els['term-requests-content'].innerHTML;

    // out-of-order-refresh: the tab's list request (sent before the answer) returns after the refresh the answer
    // triggered. The older, pre-answer list must not repaint the resolved row as open.
    {
        answer = { requests: [X, Y] };
        await ctx.loadTermRequests();
        const slow = deferred();
        answer = () => slow.promise;
        const early = ctx.loadTermRequests();          // e.g. the tab clicked again: still sees X open
        answer = (p) => (String(p).includes('/done') ? { ok: true } : { requests: [Y] });
        els['tr-url-0'].value = 'https://openvibe.wiki/tailscale-funnel';
        await ctx.answerTermRequest(0);                // answers X; its own refresh shows only Y
        assert.ok(!shown().includes('Tailscale Funnel') && shown().includes('Cloudflare Tunnel'), 'the refresh after the answer shows X resolved');
        slow.resolve({ requests: [X, Y] });            // the older request answers last
        await early;
        assert.ok(!shown().includes('Tailscale Funnel'), 'out-of-order-refresh: an older list returning late does not bring the resolved row back');
        assert.ok(shown().includes('answerTermRequest(0)') && !shown().includes('answerTermRequest(1)'), 'the rows on screen are the newest list');
        const posted = calls.length;
        answer = (p) => (String(p).includes('/done') ? { ok: true } : { requests: [] });
        els['tr-url-0'].value = 'https://openvibe.wiki/cloudflare-tunnel';
        await ctx.answerTermRequest(0);
        assert.strictEqual(calls[posted][1].body.name, 'Cloudflare Tunnel', 'row 0 answers the row shown, not the stale list\'s row 0');
    }

    // drafts-during-refresh-retry-return: an unrelated row's latest draft survives a refresh that reorders the
    // list while the draft is being typed, a refresh that fails (and its retry), and a refresh where the row is
    // briefly absent and then returns.
    {
        answer = { requests: [X, Y] };
        await ctx.loadTermRequests();
        els['tr-url-1'].value = 'https://openvibe.wiki/cloudflare-old';
        const slow = deferred();
        answer = () => slow.promise;
        const pending = ctx.loadTermRequests();
        els['tr-url-1'].value = 'https://openvibe.wiki/cloudflare-tunnel';   // typed while the refresh is in flight
        els['tr-summary-1'].value = 'Tunnel a local service';
        slow.resolve({ requests: [Y, X] });                                  // reordered: Y is now row 0
        await pending;
        assert.strictEqual(els['tr-url-0'].value, 'https://openvibe.wiki/cloudflare-tunnel', 'the latest draft follows its row through a reorder');
        assert.strictEqual(els['tr-summary-0'].value, 'Tunnel a local service', 'the latest summary draft follows its row');
        assert.strictEqual(els['tr-url-1'].value, '', 'the other row has no draft');

        answer = () => { throw new Error('down'); };
        await ctx.loadTermRequests();
        assert.ok(shown().includes('Could not load'), 'the failed refresh says so');
        answer = { requests: [Y, X] };
        await ctx.loadTermRequests();                                        // the retry
        assert.strictEqual(els['tr-url-0'].value, 'https://openvibe.wiki/cloudflare-tunnel', 'the draft survives a failed refresh and its retry');
        assert.strictEqual(els['tr-summary-0'].value, 'Tunnel a local service', 'the summary draft survives a failed refresh');

        answer = { requests: [X, Z] };
        await ctx.loadTermRequests();                                        // Y briefly absent
        assert.ok(!shown().includes('Cloudflare Tunnel'), 'Y is absent from this list');
        answer = { requests: [X, Y, Z] };
        await ctx.loadTermRequests();                                        // and back
        assert.strictEqual(els['tr-url-1'].value, 'https://openvibe.wiki/cloudflare-tunnel', 'the draft returns with its row');
        assert.strictEqual(els['tr-summary-1'].value, 'Tunnel a local service', 'the summary draft returns with its row');

        els['tr-url-1'].value = '';
        els['tr-summary-1'].value = '';
        await ctx.loadTermRequests();
        assert.strictEqual(els['tr-url-1'].value, '', 'a draft the admin cleared stays cleared');
    }

    answer = { requests: [] };
    await ctx.loadTermRequests();
    assert.ok(els['term-requests-content'].innerHTML.includes('No open term requests'), 'the empty state says so');

    answer = () => { throw new Error('down'); };
    await ctx.loadTermRequests();
    assert.ok(els['term-requests-content'].innerHTML.includes('Could not load'), 'a failed load says so instead of spinning');

    console.log('terms-admin.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
