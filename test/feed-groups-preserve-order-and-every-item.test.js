'use strict';
const assert = require('assert');
const express = require('express');
const fs = require('fs'), os = require('os'), path = require('path');
const browser = require('openvibe-shared/browser-harness');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
(async () => {
    const db = getDb();
    const now = Date.now();
    const put = (id, minutes, extra = {}) => store.upsertItem(db, { source_service: 'wiki', source_type: 'page', source_id: id,
        kind: 'wiki', site: 'wiki', site_name: 'Wiki', title: `Page ${id}`, text: `First lines of ${id}`,
        url: `https://openvibe.wiki/w/main/${id}`, occurred_at: new Date(now - minutes * 60000).toISOString(), ...extra });
    for (let n = 0; n < 121; n++) await put(`group-${n}`, n / 3);
    await put('other', 10, { kind: 'update', site: 'blog', source_service: 'blog' });
    await put('old-a', 75); await put('old-b', 76);
    await put('private', 1, { visibility: 'followers', actor_subject: 'usr_01J8Z3V9Q6N1X2Y3Z4A5B6C7E1' });
    const api = createFeedApi({ db, startCollectors: false, now: () => now, fetchImpl: async () => { throw new Error('offline'); } });
    const req = (query) => ({ query, get: () => '', cookies: {} });
    const one = await api.page(req({ limit: '1' }));
    assert.strictEqual(one.items.length, 1);
    assert.strictEqual(one.items[0].group.count, 121);
    assert.strictEqual(one.items[0].title, '121 pages in OpenVibe.Wiki');
    assert.strictEqual(one.items[0].group.items.length, 3);
    const wall = await api.page(req({ limit: '1' }), { wall: true });
    assert.strictEqual(wall.items[0].text, one.items[0].group.items.map((item) => item.title).join(' · '), 'legacy walls name the same first three pages');
    const all = [...one.items]; let cursor = one.next_cursor;
    while (cursor) { const p = await api.page(req({ limit: '1', cursor })); all.push(...p.items); cursor = p.next_cursor; }
    assert.strictEqual(all.length, 4, 'large group does not consume unrelated or older rows');
    assert.ok(all.every((c, i) => !i || Date.parse(c.at) <= Date.parse(all[i - 1].at)), 'newest first across pages');
    const anchor = Number(new URL(one.items[0].url).pathname.split('/').pop());
    const members = []; let before = null;
    do { const p = await store.listItems(db, { groupId: anchor, before, limit: 13 }); members.push(...p.rows); before = p.hasMore ? [p.rows.at(-1).occurred_at, p.rows.at(-1).id] : null; } while (before);
    assert.strictEqual(members.length, 121);
    assert.strictEqual(new Set(members.map((r) => r.source_id)).size, 121, 'every group item exactly once');
    assert.ok(!members.some((r) => r.source_id === 'private'));
    const app = express();
    app.use('/shared', express.static(path.dirname(require.resolve('openvibe-shared/package.json'))));
    app.use('/api/v1/feed', api.router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-group-chrome-'));
    const shots = process.env.OV_REVIEW_SHOTS || tmp; fs.mkdirSync(shots, { recursive: true });
    let b;
    try {
        assert.ok(browser.findChrome(), 'real Chrome is required');
        b = await browser.launch({ tmpDir: tmp });
        for (const width of [390, 1280]) for (const mode of ['dark', 'light']) {
            const p = await browser.openPage(b, await b.newContext(), { width, height: 1000, block: ['https://*'] });
            await p.goto(`http://127.0.0.1:${server.address().port}/api/v1/feed/groups/${anchor}`, { maxMs: 60000 });
            await p.evaluate(`new Promise((resolve,reject)=>{let n=0;const t=setInterval(()=>{if(window.OpenVibeThemeLoader){clearInterval(t);resolve()}else if(++n>200){clearInterval(t);reject(Error('theme loader missing'))}},50)})`);
            await p.evaluate(`OpenVibeThemeLoader.scheme.set('${mode}'); OpenVibeThemeLoader.display.set({motion:'reduced',seasonal:'off'}); new Promise(r=>setTimeout(r,350))`);
            const out = await p.evaluate(`({ width:innerWidth, scroll:document.documentElement.scrollWidth, titles:[...document.querySelectorAll('main li a')].map(a=>a.textContent), more:document.querySelector('main > a').textContent })`);
            assert.ok(out.scroll <= width + 1);
            assert.strictEqual(out.titles[0], 'Page group-0');
            assert.strictEqual(out.titles.length, 20);
            assert.strictEqual(out.more, 'More items');
            fs.writeFileSync(path.join(shots, `network-group-${width}-${mode}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
            await p.close();
        }
    } finally {
        if (b) await b.close();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('feed groups preserve chronological pagination and every public member; group links fit real Chrome in both themes');
})().catch((err) => { console.error(err); process.exit(1); });
