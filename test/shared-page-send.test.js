'use strict';
// "Shared with me" (/shared): anyone an item is shared with can send its link on, but never sees or
// changes who can open it (plan 119: Copy and Send belong to any viewer the service lets in; only the
// owner changes access).
//
// The owning service is a stub behind ctx.fetchImpl; the store is stubbed, so no database is needed.
//
//   node test/shared-page-send.test.js
const assert = require('assert');
const crypto = require('crypto');
const store = require('../server/sharing/store');
const { renderPage } = require('../server/sharing/page');

const ME = 'usr_' + 'a'.repeat(26), ALICE = 'usr_' + 'b'.repeat(26);
const now = new Date().toISOString();
// A link named in Cyrillic is six times longer once escaped: about 600 characters, still a link to send whole.
// One past what Network keeps is not cut (a cut link opens nothing): it is not kept at all.
const SLUG = 'https://openvibe.community/p/pst_slug/' + '\u043f\u0440\u0438\u0432\u0435\u0442-'.repeat(16) + 'end';
const HUGE = 'https://openvibe.community/p/pst_huge?n=' + 'z'.repeat(2100);
const grant = (id, role = 'viewer') => ({ service: 'community', kind: 'paste', item_id: id, owner_subject: ALICE, role, granted_at: now, expires_at: null });

// What the owning service answers, per item, to this viewer.
const answers = {
    pst_ok: { status: 200, body: { title: 'LOOI bridge notes', url: 'https://openvibe.community/p/pst_ok?v=2#key' } },
    pst_edit: { status: 200, body: { title: 'Shared draft', url: 'https://openvibe.community/p/pst_edit' } },
    pst_down: { status: 503, body: { error: 'unavailable' } },
    pst_away: { status: 200, body: { title: 'Elsewhere', url: 'https://evil.example/p/pst_away' } },
    pst_throw: 'throw',
    pst_slug: { status: 200, body: { title: 'Long name', url: SLUG } },
    pst_huge: { status: 200, body: { title: 'Huge link', url: HUGE } },
    pst_give: { status: 200, body: { title: 'Given to you', url: 'https://openvibe.community/p/pst_give' } },
};
const fetchImpl = async (url) => {
    const id = decodeURIComponent(String(url).split('/api/v1/paste/')[1].split('/')[0]);
    const a = answers[id];
    if (a === 'throw') throw new Error('connect ECONNREFUSED');
    return { ok: a.status < 400, status: a.status, json: async () => a.body };
};

store.listGrants = async (db, subject) => {
    assert.strictEqual(subject, ME, 'the page lists only the signed-in person');
    return [grant('pst_ok'), grant('pst_edit', 'editor'), grant('pst_down'), grant('pst_away'), grant('pst_throw'), grant('pst_slug'), grant('pst_huge')];
};
store.listTransfers = async () => [{ id: 'tr_1', service: 'community', kind: 'paste', item_id: 'pst_give', from_subject: ALICE, state: 'pending', keep_access: false, requested_at: now }];
store.personBySubject = async (db, s) => (s === ALICE ? { subject_id: ALICE, username: 'alice', display_name: 'Alice' } : null);

const ctx = {
    db: {}, config: { baseUrl: 'https://openvibe.network', services: {} },
    privateKey: crypto.randomBytes(32).toString('hex'), issuer: 'https://openvibe.network',
    serviceBase: () => 'http://community.internal', fetchImpl,
};

(async () => {
    const html = await renderPage(ctx, { id: 7, subject_id: ME, username: 'me', role: 'user' });
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    const rows = main.split('<li class="ovk-row').slice(1);
    const rowOf = (text) => {
        const r = rows.filter((x) => x.includes(text));
        assert.strictEqual(r.length, 1, `one row for ${text}`);
        return r[0];
    };
    const shareButtons = (r) => r.match(/<button[^>]*data-ov-share-sheet[^>]*>/g) || [];

    // A viewer sends the link the service gave, exactly: nothing added, nothing taken off.
    const ok = shareButtons(rowOf('LOOI bridge notes'));
    assert.strictEqual(ok.length, 1, 'a viewer can send the item');
    assert.ok(ok[0].includes('data-url="https://openvibe.community/p/pst_ok?v=2#key"'), 'the link goes as the service gave it: ' + ok[0]);
    assert.ok(ok[0].includes('data-title="LOOI bridge notes"'));
    assert.ok(/<a class="ovk-btn[^"]*" href="https:\/\/openvibe\.community\/p\/pst_ok\?v=2#key"/.test(rowOf('LOOI bridge notes')), 'Open goes to the item');

    // Can edit is not owner: the sheet still only sends.
    assert.strictEqual(shareButtons(rowOf('Shared draft')).length, 1, 'an editor can send the item');

    // The sheet never gets a kind or an id from this page, so it never offers "Who can open this".
    for (const b of main.match(/<button[^>]*data-ov-share-sheet[^>]*>/g) || []) {
        assert.ok(!/data-kind=|data-id=/.test(b), 'no access controls for someone who is not the owner: ' + b);
    }
    assert.strictEqual((main.match(/data-ov-share-sheet/g) || []).length, 3, 'only the three items with a whole link from their service can be sent');

    // A long link goes whole: the same link Open goes to, ending where the service ended it.
    const slug = new URL(SLUG).toString();
    assert.ok(slug.length > 500 && slug.length < 2048, 'the escaped link is long: ' + slug.length);
    const sent = shareButtons(rowOf('Long name'));
    assert.strictEqual(sent.length, 1, 'a long link can be sent');
    assert.ok(sent[0].includes('data-url="' + slug + '"'), 'the long link goes whole, never cut: ' + sent[0].slice(0, 120));
    assert.ok(rowOf('Long name').includes('href="' + slug + '"'), 'Open goes to the whole link');

    // A link past what Network keeps is not cut into one that opens nothing: there is no link, so no Share.
    const huge = rowOf('Huge link');
    assert.ok(!huge.includes('data-ov-share-sheet') && !huge.includes('pst_huge'), 'no cut link to open or send');

    // A service that failed, threw, or named a link off its own hosts gives nothing to send.
    const unsendable = rows.filter((x) => x.includes('a paste on') || x.includes('Elsewhere') || x.includes('Huge link'));
    for (const r of unsendable) {
        assert.ok(!r.includes('data-ov-share-sheet'), 'no link, no Share: ' + r.slice(0, 200));
        assert.ok(!r.includes('evil.example'), 'a link off the service is never shown');
    }
    assert.strictEqual(unsendable.length, 4, 'the down, thrown, foreign and too long items stay listed');

    // A transfer waiting for an answer is not shared with this person yet: Accept and Decline only.
    const give = rowOf('Given to you');
    assert.ok(give.includes('share=accept') && give.includes('share=decline'));
    assert.ok(!give.includes('data-ov-share-sheet'), 'a pending transfer cannot be sent on');

    // The page says who changes access, in plain words.
    assert.ok(main.includes('Only the owner can change who can open it.'), 'the note says who changes access');

    console.log('ok shared-page-send: viewers send the service link as is; access stays with the owner');
})().catch((err) => { console.error(err); process.exit(1); });
