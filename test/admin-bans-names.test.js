'use strict';
// The admin's Bans page names each ban (UI note #308, Codex 12-09: 15 of 28 production bans read "user null", and
// "Allow access again" could not say whose). An account by its name, a network address by its last part only, a guest,
// an account since deleted, and a channel's own ban with its channel; each lifted by its ban id. An older Live's rows
// (banned_username, a raw ip_address) still read right, and the raw address is never shown.
//   node test/admin-bans-names.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'moderation.js'), 'utf8');
const box = { innerHTML: '' };
let answer = { bans: [] };
const ctx = {
    console,
    document: { getElementById: (id) => (id === 'bans-content' ? box : null) },
    window: {},
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    timeAgo: () => '2 days ago',
    toast: () => {},
    api: async () => answer,
    currentUser: { is_owner: true },
};
vm.createContext(ctx);
vm.runInContext(src + '\n;globalThis.__m = { loadBans };', ctx);

(async () => {
    answer = { bans: [
        { id: 11, kind: 'account', scope: 'site', user_id: 7, username: 'spammer', reason: 'spam', banned_by_username: 'alex', created_at: '2026-12-01' },
        { id: 12, kind: 'address', scope: 'site', user_id: null, username: null, address_hint: '…113.45', reason: 'raid' },
        { id: 13, kind: 'guest', scope: 'channel', user_id: null, stream_id: 9, channel_username: 'alex', stream_title: 'Robot night' },
        { id: 14, kind: 'deleted', scope: 'site', user_id: null },
    ] };
    await ctx.__m.loadBans();
    const html = box.innerHTML;
    assert.ok(!/user null/.test(html), 'no "user null"');
    assert.match(html, /@spammer/);
    assert.match(html, /A network address ending 113\.45/);
    assert.match(html, /A guest \(not signed in\)/);
    assert.match(html, /An account since deleted/);
    assert.match(html, /On <a class="ban-who"[^>]*>@alex<\/a>'s channel · Robot night/);
    assert.match(html, /3 bans across the site, 1 on single channels\./);
    for (const id of [11, 12, 13, 14]) assert.ok(html.includes(`liftBan('${id}')`), `ban ${id} is lifted by its id`);

    // An older Live: the name as banned_username, a raw address (never shown).
    answer = { bans: [
        { id: 21, user_id: 8, banned_username: 'olduser', ip_address: '198.51.100.7' },
        { id: 22, user_id: null, ip_address: '198.51.100.9' },
    ] };
    await ctx.__m.loadBans();
    assert.match(box.innerHTML, /@olduser/);
    assert.match(box.innerHTML, /A network address</);
    assert.ok(!box.innerHTML.includes('198.51.100'), 'the raw address is never shown');
    console.log('admin-bans-names: each ban named (account, address, guest, deleted, channel), lifted by its id; no raw address');
})().catch((e) => { console.error(e); process.exit(1); });
