'use strict';
// The admin's "Archive removals" tab (plan-public-chat-1218 piece 6): Live's proxy queue of public chat archive
// removal requests. Each card links the archived message, says why removal was requested and escapes the note; staff
// remove it from the archive or decline with an optional decision note, and settled requests show who decided and why.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const html = read('public/admin.html');
assert.ok(html.includes(`onclick="showTab('archive-requests',this)"`), 'a tab in the moderation group');
assert.ok(html.includes('id="sec-archive-requests"') && html.includes('id="archive-requests-content"') && html.includes('id="archive-requests-filter"'));
assert.ok(/'archive-requests': \(\) => loadArchiveRemovalRequests\(\)/.test(read('public/js/admin/boot.js')), 'the tab has its loader');

const els = {
    'archive-requests-content': { innerHTML: '' },
    'archive-requests-filter': { innerHTML: '' },
    'archive-decision-note-12': { value: '  contains an address  ' },
};
const calls = [];
const toasts = [];
let answer = null;
const ctx = {
    document: { getElementById: (id) => els[id] || null },
    window: {},
    console,
    encodeURIComponent,
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    timeAgo: () => '2h ago',
    toast: (m, k) => toasts.push([m, k]),
    api: async (p, opts) => { calls.push([p, opts || null]); if (typeof answer === 'function') return answer(p, opts); return answer; },
};
vm.createContext(ctx);
vm.runInContext(read('public/js/admin/moderation.js'), ctx);

(async () => {
    answer = {
        status: 'open',
        requests: [
            { id: 12, ref: 'c9001', source: 'chat', reason: 'private', note: 'my <address> is 1 Main', requester_subject: 'usr_01J0000000000000000000000A', status: 'open', created_at: '2026-12-19 10:00:00', decided_at: null, decided_by: null, decision_note: null },
            { id: 13, ref: 'l44', source: 'relay', reason: 'illegal', note: null, status: 'open', created_at: '2026-12-19 09:00:00', decided_at: null, decided_by: null, decision_note: null },
        ],
    };
    await ctx.loadArchiveRemovalRequests();
    assert.deepStrictEqual(calls[0], ['/api/admin/streamer-mod/archive-removal-requests?status=open&limit=100', null], 'the open queue through the moderator proxy');
    const out = els['archive-requests-content'].innerHTML;
    assert.ok(out.includes('href="https://openvibe.chat/logs/m/c9001"'), 'links the archived message permalink');
    assert.ok(out.includes('&lt;address&gt;') && !out.includes('<address>'), 'notes are escaped');
    assert.ok(out.includes('Contains private information') && out.includes('It is illegal'), 'the reasons in plain words');
    assert.ok(out.includes('signed-in requester usr_01J0000000000000000000000A') && out.includes('guest or relayed name'), 'who asked');
    assert.ok(out.includes("decideArchiveRemoval(12,'remove')") && out.includes("decideArchiveRemoval(12,'decline')"), 'both decisions on an open request');
    assert.ok(out.includes('id="archive-decision-note-12"'), 'an optional decision note');
    assert.ok(els['archive-requests-filter'].innerHTML.includes('Open') && els['archive-requests-filter'].innerHTML.includes('Removed') && els['archive-requests-filter'].innerHTML.includes('Declined'), 'status filters');

    answer = (p, opts) => {
        if (opts && opts.method === 'POST') return { request: { id: 12, status: 'removed' } };
        return { status: 'open', requests: [] };
    };
    await ctx.decideArchiveRemoval(12, 'remove');
    const post = calls.find((c) => c[1] && c[1].method === 'POST');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(post)), ['/api/admin/streamer-mod/archive-removal-requests/12', { method: 'POST', body: { decision: 'remove', note: 'contains an address' } }]);
    assert.deepStrictEqual(toasts[0], ['Removed from the public archive', 'success']);
    assert.strictEqual(calls.at(-1)[0], '/api/admin/streamer-mod/archive-removal-requests?status=open&limit=100', 'the queue reloads after a decision');

    delete els['archive-decision-note-12'];
    answer = (p, opts) => (opts && opts.method === 'POST' ? { request: { id: 13, status: 'declined' } } : { status: 'open', requests: [] });
    await ctx.decideArchiveRemoval(13, 'decline');
    const decline = calls.filter((c) => c[1] && c[1].method === 'POST').at(-1);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(decline[1])), { method: 'POST', body: { decision: 'decline' } }, 'no empty note is sent');
    assert.deepStrictEqual(toasts[1], ['Request declined', 'success']);

    answer = { status: 'declined', requests: [{ id: 13, ref: 'l44', source: 'relay', reason: 'illegal', note: null, status: 'declined', created_at: '2026-12-19 09:00:00', decided_by: '71', decided_at: '2026-12-19 11:00:00', decision_note: 'context is fine' }] };
    await ctx.loadArchiveRemovalRequests('declined');
    assert.ok(calls.at(-1)[0].includes('status=declined'));
    const settled = els['archive-requests-content'].innerHTML;
    assert.ok(settled.includes('Declined by 71') && settled.includes('Staff note: context is fine'), 'shows who settled it and the note');
    assert.ok(!settled.includes('decideArchiveRemoval(13'), 'a settled request has no decision buttons');

    answer = async () => { const e = new Error('Moderator access required'); e.status = 403; throw e; };
    await ctx.loadArchiveRemovalRequests('open');
    assert.ok(els['archive-requests-content'].innerHTML.includes('Moderators and admins only.'));

    answer = async (p, opts) => { if (opts && opts.method === 'POST') { const e = new Error('Request already removed'); e.status = 409; throw e; } return { status: 'open', requests: [] }; };
    await ctx.loadArchiveRemovalRequests('open');
    const before = toasts.length;
    const callsBefore409 = calls.length;
    await ctx.decideArchiveRemoval(12, 'remove');
    assert.strictEqual(toasts.length, before + 1);
    assert.deepStrictEqual(toasts.at(-1), ['Request already removed', 'error']);
    assert.ok(calls.slice(callsBefore409).filter((c) => c[0].includes('archive-removal-requests?')).length >= 1, 'a 409 refreshes the queue');

    // Slow filter replies are fenced: an older open answer cannot replace the latest declined filter.
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    const seenUrls = [];
    answer = async (p) => {
        seenUrls.push(p);
        if (p.includes('status=open') && p.includes('limit=100')) { await slow; return { status: 'open', requests: [{ id: 31, ref: 'c31', source: 'chat', reason: 'mine', note: 'old filter', status: 'open', created_at: '2026-12-19 10:00:00' }] }; }
        if (p.includes('status=declined')) return { status: 'declined', requests: [{ id: 32, ref: 'c32', source: 'chat', reason: 'mine', note: 'latest filter', status: 'declined', decided_by: '71', decided_at: '2026-12-19 11:00:00' }] };
        return { status: 'open', requests: [] };
    };
    const slowLoad = ctx.loadArchiveRemovalRequests('open');
    await ctx.loadArchiveRemovalRequests('declined');
    releaseSlow();
    await slowLoad;
    assert.ok(els['archive-requests-content'].innerHTML.includes('latest filter') && !els['archive-requests-content'].innerHTML.includes('old filter'), 'stale filter reply ignored');

    // A cursor response offers Show more and forwards the cursor to the queue endpoint; the next page appends so
    // earlier cards stay visible.
    answer = (p) => ({
        status: 'removed',
        requests: p.includes('cursor=41')
            ? [{ id: 42, ref: 'c42', source: 'chat', reason: 'mine', note: 'second page', status: 'removed', decided_by: '71', decided_at: '2026-12-19 12:05:00' }]
            : [{ id: 41, ref: 'c41', source: 'chat', reason: 'mine', note: 'later page', status: 'removed', decided_by: '71', decided_at: '2026-12-19 12:00:00' }],
        next_cursor: p.includes('cursor=41') ? null : '41',
    });
    await ctx.loadArchiveRemovalRequests('removed');
    assert.ok(els['archive-requests-content'].innerHTML.includes('loadMoreArchiveRemovalRequests()'), 'next cursor offers Show more');
    assert.ok(els['archive-requests-content'].innerHTML.includes('c41'), 'the first page is rendered');
    await ctx.loadMoreArchiveRemovalRequests();
    assert.ok(calls.at(-1)[0].includes('cursor=41'), 'Show more forwards the cursor');
    const afterMore = els['archive-requests-content'].innerHTML;
    assert.ok(afterMore.includes('c41') && afterMore.includes('c42'), 'Show more appends the next page and keeps the first');
    assert.ok(!afterMore.includes('loadMoreArchiveRemovalRequests()'), 'no Show more after the last page');
    console.log('admin-archive-removals: the queue reads, links and escapes requests, and removes or declines them');
})().catch((e) => { console.error(e); process.exit(1); });
