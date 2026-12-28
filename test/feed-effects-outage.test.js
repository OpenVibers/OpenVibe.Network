'use strict';
// While OpenVibe.Inventory is down, the feed asks it at most once a minute (server/feed/effects.js):
//   - a person already cached is remembered as failed too, so the next page does not ask again;
//   - the name effect a person had is kept through the outage;
//   - after the minute Inventory is asked again, and its answer is used.
//   node test/feed-effects-outage.test.js
const assert = require('assert');
const { createEffects, TTL_MS } = require('../server/feed/effects');

(async () => {
    const A = 'usr_01HZZZZZZZZZZZZZZZZZZZZZZA';
    const B = 'usr_01HZZZZZZZZZZZZZZZZZZZZZZB';
    let clock = 1_000_000;
    let down = false;
    const asked = [];
    const fetchImpl = async (url) => {
        asked.push(new URL(url).searchParams.get('subjects').split(','));
        if (down) throw new Error('connect ECONNREFUSED');
        return {
            ok: true,
            json: async () => ({ equipped: [
                { subject: A, slots: { 'live.name_effect:effect': { token: 'name-fx-rainbow' } } },
                { subject: B, slots: {} },
            ] }),
        };
    };
    const fx = createEffects({ baseUrl: 'https://inventory.example', fetchImpl, now: () => clock });

    // Inventory answers: A wears an effect, B none.
    let got = await fx.effects([A, B]);
    assert.strictEqual(got.get(A), 'name-fx-rainbow');
    assert.strictEqual(got.get(B), null);
    assert.strictEqual(asked.length, 1);

    // A minute later Inventory is down: one page asks it once.
    clock += TTL_MS + 1;
    down = true;
    got = await fx.effects([A, B]);
    assert.strictEqual(asked.length, 2, 'the first page after the minute asks Inventory');
    assert.strictEqual(got.get(A), 'name-fx-rainbow', 'the effect a person had is kept through the outage');
    assert.strictEqual(got.get(B), null);

    // The next pages in the same minute do not ask again, for the people cached before either.
    for (let i = 0; i < 5; i++) {
        clock += 1000;
        got = await fx.effects([A, B]);
        assert.strictEqual(got.get(A), 'name-fx-rainbow');
    }
    assert.strictEqual(asked.length, 2, 'a failure is remembered for a minute for everyone asked');

    // After the minute Inventory is asked again, and its answer counts.
    clock += TTL_MS + 1;
    down = false;
    got = await fx.effects([A, B]);
    assert.strictEqual(asked.length, 3, 'Inventory is asked again after the minute');
    assert.deepStrictEqual(asked[2].sort(), [A, B].sort());
    assert.strictEqual(got.get(A), 'name-fx-rainbow');

    console.log('feed-effects-outage: a failed Inventory call is remembered for a minute for everyone: passed');
})().catch((err) => { console.error(err); process.exit(1); });
