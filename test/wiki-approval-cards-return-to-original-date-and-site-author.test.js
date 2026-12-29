'use strict';
const assert = require('node:assert/strict');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedSources } = require('../server/feed/sources');
(async () => {
    const db = getDb();
    const original = '2026-10-20T10:00:00.000Z';
    const approval = '2026-12-27T01:00:00.000Z';
    for (const id of ['old-page', 'unavailable', 'mismatch']) await store.upsertItem(db, {
        source_service: 'wiki', source_type: 'page', source_id: id, site: 'wiki', kind: 'wiki',
        title: id, url: `https://openvibe.wiki/w/main/${id}`, occurred_at: approval,
        actor_subject: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', actor_name: 'Alex', origin: 'user', counts: { views: 17 },
    });
    let available = false;
    const sources = createFeedSources({ db, log: { warn() {} }, config: { feed: { wikiUrl: 'https://openvibe.wiki' } }, fetchImpl: async (url) => {
        const id = new URL(url).pathname.split('/').pop().replace('.json', '');
        if (id === 'unavailable' && !available) throw new Error('Test outage');
        return { ok: true, json: async () => ({ id: id === 'mismatch' ? 'wrong' : id, url: `https://openvibe.wiki/w/main/${id}`,
            state: 'published', visibility: 'public', revision_published_at: original, published_at: approval, authorship: { mode: 'ai' } }) };
    } });
    assert.equal(await sources.reconcileWikiPages(), 1);
    const row = await db.prepare("SELECT * FROM feed_items WHERE source_id = 'old-page'").get();
    assert.equal(new Date(row.occurred_at).toISOString(), original);
    assert.equal(row.actor_subject, null); assert.equal(row.actor_name, null);
    assert.equal(row.origin, 'system'); assert.equal(row.label, 'Wiki');
    assert.equal(row.counts.views, 17);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM feed_items').get()).n, 3, 'no publication created or unverified row deleted');
    assert.equal((await store.listItems(db, { since: '2026-12-26T00:00:00Z' })).rows.some((x) => x.source_id === 'old-page'), false, 'approval card leaves tonight’s feed');
    available = true;
    await sources.reconcileWikiPages(); // finish the scan, then retry unresolved rows
    assert.equal(await sources.reconcileWikiPages(), 1);
    const mismatch = await db.prepare("SELECT * FROM feed_items WHERE source_id = 'mismatch'").get();
    assert.equal(mismatch.wiki_reconciled_at, null);
    console.log('old Wiki approval cards return to publication time and site authorship; outages retry safely');
})().catch((err) => { console.error(err); process.exit(1); });
