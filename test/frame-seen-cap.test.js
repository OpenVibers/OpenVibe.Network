'use strict';
// Who is online stays quick at its caps (audit 12-24). Once 50,000 guests (or 20,000 members) are in the
// thirty-minute window, each newcomer drops only the guest seen longest ago: the store never copies and sorts the
// whole map again, someone seen again is kept, and a lookup still running finds its own entry.
//   node test/frame-seen-cap.test.js
const assert = require('node:assert/strict');
const seen = require('../server/frame/seen');

const NOW = Date.parse('2026-12-27T12:00:00Z');
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const subjectOf = (n) => {
    let s = '';
    for (let i = 0; i < 26; i++) { s = CROCKFORD[n % 32] + s; n = Math.floor(n / 32); }
    return `usr_${s}`;
};

/** How many times Array.prototype.sort runs while `fn` runs. */
function sorts(fn) {
    const real = Array.prototype.sort;
    let n = 0;
    Array.prototype.sort = function (...args) { n++; return real.apply(this, args); };
    try { fn(); } finally { Array.prototype.sort = real; }
    return n;
}

(async () => {
    // Guests: fill to the cap, the first one seen again near the end.
    seen.reset();
    for (let i = 0; i < seen.MAX_GUESTS; i++) seen.seenGuest(`198.51.100.${i % 250}`, `browser-${i}`, NOW + i);
    seen.seenGuest('198.51.100.0', 'browser-0', NOW + seen.MAX_GUESTS);   // guest 0, seen again
    assert.equal(seen.state().guests, seen.MAX_GUESTS);

    const arrivals = 200;
    const ran = sorts(() => {
        for (let i = 0; i < arrivals; i++) seen.seenGuest(`203.0.113.${i % 250}`, `newcomer-${i}`, NOW + seen.MAX_GUESTS + 1 + i);
    });
    assert.equal(ran, 0, `${arrivals} newcomers over the guest cap sorted the whole map ${ran} times`);
    assert.equal(seen.state().guests, seen.MAX_GUESTS, 'the guest map stays at its cap');

    // A lookup in flight for the guest seen again finds its own entry (same object), so its chat number is kept.
    let settle;
    seen.seenGuest('198.51.100.0', 'browser-0', NOW + seen.MAX_GUESTS + arrivals + 1, 'live', () => new Promise((r) => { settle = r; }));
    seen.seenGuest('198.51.100.0', 'browser-0', NOW + seen.MAX_GUESTS + arrivals + 2, 'live', () => assert.fail('the lookup in flight is reused'));
    await Promise.resolve();
    settle(42);
    await new Promise((r) => setImmediate(r));

    const snap = seen.snapshot(NOW + seen.MAX_GUESTS + arrivals + 3);
    assert.equal(snap.guests, seen.MAX_GUESTS);
    assert.equal(snap.guestList[0].anon, 42, 'the guest seen again keeps its decoration');
    // Guests 1..200 (the oldest sightings) went; guest 0 (seen again) and guest 201 stay.
    const before = seen.state().guests;
    seen.forgetGuest('198.51.100.1', 'browser-1', NOW);
    assert.equal(seen.state().guests, before, 'the guest seen longest ago was dropped');
    seen.forgetGuest('198.51.100.0', 'browser-0', NOW);
    assert.equal(seen.state().guests, before - 1, 'the guest seen again was kept');
    seen.forgetGuest(`198.51.100.${201 % 250}`, 'browser-201', NOW);
    assert.equal(seen.state().guests, before - 2, 'a newer guest was kept');
    console.log('guests over the cap: one drop per newcomer, no full sort, someone seen again kept passed');

    // Members: the same at 20,000.
    seen.reset();
    for (let i = 0; i < seen.MAX_MEMBERS; i++) seen.seenMember(subjectOf(i), null, NOW + i);
    seen.seenMember(subjectOf(0), 'live', NOW + seen.MAX_MEMBERS);   // member 0, seen again
    const memberSorts = sorts(() => {
        for (let i = 0; i < arrivals; i++) seen.seenMember(subjectOf(seen.MAX_MEMBERS + i), null, NOW + seen.MAX_MEMBERS + 1 + i);
    });
    assert.equal(memberSorts, 0, `${arrivals} newcomers over the member cap sorted the whole map ${memberSorts} times`);
    const members = seen.snapshot(NOW + seen.MAX_MEMBERS + arrivals + 1).members;
    assert.equal(members.size, seen.MAX_MEMBERS);
    assert.ok(members.has(subjectOf(0)), 'the member seen again was kept');
    assert.equal(members.get(subjectOf(0)).site, 'live');
    assert.ok(!members.has(subjectOf(1)) && !members.has(subjectOf(arrivals)), 'the members seen longest ago were dropped');
    assert.ok(members.has(subjectOf(arrivals + 1)) && members.has(subjectOf(seen.MAX_MEMBERS + arrivals - 1)));
    console.log('members over the cap: one drop per newcomer, no full sort, someone seen again kept passed');

    // The window still empties on its own.
    assert.equal(seen.snapshot(NOW + seen.MAX_MEMBERS + arrivals + seen.WINDOW_MS + 1).members.size, 0);
    seen.reset();
    console.log('frame seen caps passed');
})().catch((e) => { console.error(e); process.exit(1); });
