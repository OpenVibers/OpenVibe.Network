'use strict';
// Exercise the real Storage table and esc() with in-memory Live responses, never a real account or service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function panel(api) {
    const table = { innerHTML: '', querySelectorAll: () => [] };
    const ctx = vm.createContext({
        window: { location: { origin: 'https://network.test' }, addEventListener() {} },
        document: { addEventListener() {}, getElementById: id => id === 'vod-table' ? table : null },
        localStorage: { getItem: () => null },
    });
    for (const file of ['core.js', 'content.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/admin', file), 'utf8'), ctx);
    }
    ctx.api = api;
    return { table, load: ctx.loadVodTable };
}

(async () => {
    const calls = [];
    const { table, load } = panel(async path => {
        calls.push(path);
        return { users: [{ id: 9, display_name: 'Wrong' }] };
    });
    await load({ vods: [
        { id: 1, user_id: '908', username: 'old', owner_display_name: 'NeW' },
        { id: 2, user_id: 8, owner_display_name: '<i>&"Hi"</i>' },
        { id: 3, user_id: 9, username: 'old', owner_display_name: null },
        { id: 4, owner_display_name: 'NoID', username: 'old' },
    ] });
    assert.match(table.innerHTML, /<td>NeW<\/td>/, 'the current owner wins over an old recording handle');
    assert.match(table.innerHTML, /<td>&lt;i&gt;&amp;&quot;Hi&quot;&lt;\/i&gt;<\/td>/, 'labels stay escaped');
    assert.match(table.innerHTML, /<td>User #9<\/td>/);
    assert.match(table.innerHTML, /<td>Unknown<\/td>/);
    assert.doesNotMatch(table.innerHTML, /Wrong|NoID|old/);
    assert.deepEqual(calls, [], 'no directory lookup for projected or explicitly unresolved rows');

    const old = { vods: [
        { id: 1, user_id: '7', username: 'old' }, { id: 2, user_id: 8, username: 'unresolved' },
        { id: 3, user_id: [7] }, { id: 4, user_id: '07' }, { id: 5, user_id: 9, owner_display_name: null },
    ] };
    let names;
    const legacy = panel(async path => {
        calls.push(path);
        if (path.startsWith('/api/admin/streamer/storage/vods?')) return old;
        if (!names) throw new Error('directory unavailable');
        return { users: names };
    });
    await legacy.load(old);
    assert.match(legacy.table.innerHTML, /<td>User #7<\/td>/);
    assert.doesNotMatch(legacy.table.innerHTML, /old|unresolved/);
    names = [{ id: 7, display_name: 'NeW' }, { id: 9, display_name: 'Wrong' }, { id: '77', username: 'old', display_name: 'Reused' }];
    await legacy.load();
    assert.match(legacy.table.innerHTML, /<td>NeW<\/td>/, 'an unavailable directory is retried on reload');
    assert.match(legacy.table.innerHTML, /<td>User #8<\/td>/);
    assert.equal(legacy.table.innerHTML.match(/<td>Unknown<\/td>/g).length, 2, 'malformed IDs cannot alias user 7');
    assert.doesNotMatch(legacy.table.innerHTML, /Wrong|Reused|old|unresolved/);
    names = [{ id: '7', display_name: 'New' }];
    await legacy.load(old);
    assert.match(legacy.table.innerHTML, /<td>New<\/td>/, 'edits are not hidden behind a page-lifetime cache');
    names.push({ id: 7, display_name: 'Conflict' });
    await legacy.load(old);
    assert.match(legacy.table.innerHTML, /<td>User #7<\/td>/, 'ambiguous directory IDs have no label');
    assert.ok(calls.every(p => p === '/api/admin/streamer/users?limit=200' || p.startsWith('/api/admin/streamer/storage/vods?')));

    let release;
    const delayed = panel(() => new Promise(resolve => { release = resolve; }));
    const previous = delayed.load(old);
    await delayed.load({ vods: [{ id: 1, user_id: 7, owner_display_name: 'Latest' }] });
    release({ users: [{ id: 7, display_name: 'Earlier' }] });
    await previous;
    assert.match(delayed.table.innerHTML, /<td>Latest<\/td>/, 'a previous sort cannot overwrite a newer result');
    console.log('admin Storage: current and legacy labels, escaping, unavailable or ambiguous owner and stale response passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
