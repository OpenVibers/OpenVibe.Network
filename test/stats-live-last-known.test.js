'use strict';
// Last observed Live numbers are per field, in memory only, with independent 24-hour expiry. Fake Live/DB, no network.
const assert = require('assert');
const { createOpenStats, render } = require('../server/stats/open');

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const db = { prepare: () => ({ all: async () => [], get: async () => ({ n: 0 }) }) };
const NOW = Date.parse('2026-12-26T12:00:00Z');

(async () => {
    let clock = NOW;
    let hero = { chatMessages: null, weeklyActive: null, liveNow: null };
    const statsOf = () => createOpenStats({
        db, now: () => clock, liveUrl: 'http://live.test', p1Public: false, sites: [],
        toolsOf: () => ({ tools: [] }),
        fetchImpl: async url => new URL(url).pathname === '/api/home/hero' && hero !== null
            ? { ok: true, json: async () => ({ stats: hero }) } : { ok: false },
    });
    const stats = statsOf();
    const read = days => stats.collect(days || 7, { refresh: true });
    const fields = data => [data.live.messages, data.live.chatted_7d, data.live.live_now];

    const unknown = await read();
    assert.deepStrictEqual(fields(unknown), [null, null, null], 'never observed means unknown');
    assert.match(render(unknown, 7), /<b>—<\/b><span>Messages<\/span>/);

    const knownAt = NOW + MIN;
    clock = knownAt;
    hero = { chatMessages: 74680, weeklyActive: 127, liveNow: 2 };
    assert.deepStrictEqual(fields(await read()), [74680, 127, 2]);

    clock = knownAt + 5 * MIN;
    hero = { chatMessages: null, weeklyActive: null, liveNow: null };
    const held = await read(30);
    assert.deepStrictEqual(fields(held), [74680, 127, 2], 'a null does not blank a known number, even in another window');
    assert.match(render(held, 30), /<b>74,680<\/b><span>Messages<\/span>/);
    assert.match(render(held, 30), /<b>127<\/b><span>Chatted, 7 days<\/span>/);

    const zeroAt = knownAt + 10 * MIN;
    clock = zeroAt;
    hero = { chatMessages: 0, weeklyActive: null, liveNow: null };
    const zero = await read();
    assert.deepStrictEqual(fields(zero), [0, 127, 2], 'a genuine zero replaces the older positive number');
    assert.match(render(zero, 7), /<b>0<\/b><span>Messages<\/span>/);

    clock = knownAt + DAY - 1;
    hero = { chatMessages: null, weeklyActive: null, liveNow: null };
    assert.deepStrictEqual(fields(await read()), [0, 127, 2], 'still known one millisecond before expiry');

    clock = knownAt + DAY;
    const expired = await read();
    assert.deepStrictEqual(fields(expired), [0, null, null], 'the other fields expire at their own observation, nulls never renew it');
    assert.match(render(expired, 7), /<b>—<\/b><span>Chatted, 7 days<\/span>/);
    assert.match(render(expired, 7), /<b>0<\/b><span>Messages<\/span>/);

    clock = zeroAt + DAY;
    assert.deepStrictEqual(fields(await read()), [null, null, null], 'the independently observed zero expires too');

    hero = { chatMessages: 19, weeklyActive: 3 };
    assert.deepStrictEqual(fields(await read()), [19, 3, null], 'a new answer starts a new observation');
    clock += MIN;
    hero = null;
    assert.strictEqual((await read()).live, null, 'a wholly unavailable upstream keeps the existing missing-source result');
    clock += MIN;
    hero = { chatMessages: null, weeklyActive: null };
    assert.deepStrictEqual(fields(await read()), [19, 3, null], 'the failed read did not erase or renew observation times');
    assert.deepStrictEqual(fields(await statsOf().collect(7)), [null, null, null], 'a new instance starts empty, nothing persisted');
    console.log('stats-live-last-known: field-local memory, null/zero/dash, independent 24-hour expiry and fresh instance passed');
})().catch(err => { console.error(err); process.exit(1); });
