'use strict';
// "Your standing" on /my (plan card 07 ID-03): the person's own level from /api/v1/me/standing, how it scales their
// limits, why and what raises it; the limits that never scale said plainly; an unknown answer or an error draws only
// "not available"; an anonymous session asks nothing. No money words, no role or access, no other person.
//   node test/my-standing-card.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createStanding } = require('../server/identity/standing');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
const JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'standing.js'), 'utf8');
const PROFILE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'profile.js'), 'utf8');

assert.match(HTML, /<section class="card" id="standing-card" aria-labelledby="standing-title" hidden>/, 'the card, hidden until it loads');
assert.ok(HTML.indexOf('id="account-id-card"') < HTML.indexOf('id="standing-card"'), 'after the account ID');
assert.ok(HTML.indexOf('id="standing-card"') < HTML.indexOf('id="avatar-card"'), 'before the avatar');
assert.ok(HTML.includes('<script src="/js/my/standing.js" defer></script>'), 'its script');
assert.match(PROFILE, /startUsernameEditor\(data\.user\);\s*loadStanding\(\);/, 'started for a signed-in person only');
const fixed = HTML.slice(HTML.indexOf('id="standing-card"'), HTML.indexOf('id="avatar-card"'));
assert.match(fixed, /file size, disk space, how many things run at once, and limits for apps, services and people who are not signed in/, 'what never scales');
assert.match(fixed, /not what you may do/, 'a level is not access');

class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this._text = ''; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k); }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
}

function page({ anon = false, answer } = {}) {
    const ids = { 'standing-card': Object.assign(new Node('section'), { hidden: true }), 'standing-body': new Node('div') };
    const asked = [];
    const sandbox = {
        document: { getElementById: (id) => ids[id] || null, createElement: (t) => new Node(t) },
        Number, String, Array, Object,
        isAnonSession: () => anon,
        apiFetch: async (p, o) => { asked.push([p, o]); if (answer instanceof Error) throw answer; return answer; },
    };
    vm.runInNewContext(JS, sandbox);
    return { card: ids['standing-card'], body: ids['standing-body'], asked, sandbox };
}
const lines = (body) => body.children.map((c) => c.textContent);

(async () => {
    // The answers the route gives (server/identity/standing.js view): normal progress, a sanction, the top level.
    const now = Date.parse('2026-12-21T12:00:00Z');
    let sanctions = 0;
    const db = { prepare: (sql) => ({ get: async () => (/moderation_audit/.test(sql) ? { n: sanctions } : { n: 0, balance: 0 }) }) };
    const s = createStanding({ db, now: () => now, holdings: async () => ({ opencoins: 0, vibesValue: 0, vibesShown: 0 }), log: null });
    const user = (o) => ({ id: 1, subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', role: 'user', is_banned: 0, email_verified: 1,
        created_at: new Date(now - 5 * 86400000).toISOString(), ...o });

    let p = page({ answer: await s.view(user()) });
    await p.sandbox.loadStanding();
    assert.deepStrictEqual(p.asked.map((a) => a[0]), ['/api/v1/me/standing'], 'only their own standing, nothing else asked');
    assert.strictEqual(p.asked[0][1], undefined, 'a plain read');
    assert.strictEqual(p.card.hidden, false);
    assert.strictEqual(lines(p.body)[0], 'Member: your limits are 2 times what a new account gets.');
    assert.deepStrictEqual(p.body.children[1].children.map((c) => c.textContent), ['a verified member'], 'why');
    assert.match(lines(p.body)[2], /to become a Regular/, 'what raises it');

    sanctions = 1;
    p = page({ answer: await s.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P57' })) });
    await p.sandbox.loadStanding();
    assert.strictEqual(lines(p.body)[0], 'Limited: your limits are half of what a new account gets.', 'a sanction shrinks them');
    assert.match(p.body.textContent, /1 sanction in the last 90 days/);
    assert.match(p.body.textContent, /lifts by itself 90 days after the last one/);
    sanctions = 0;

    p = page({ answer: await s.view(user({ role: 'admin' })) });
    await p.sandbox.loadStanding();
    assert.strictEqual(lines(p.body)[0], 'Trusted: your limits are 8 times what a new account gets.');
    assert.strictEqual(lines(p.body).at(-1), 'This is the top level.');

    // Unknown answers and errors: no level, no factor guessed, the limits left as they are.
    const unavailable = 'Your standing is not available right now. Your limits stay as they are.';
    for (const answer of [{}, null, { level: 7, name: 'Gold', factor: 16 }, { level: 2, name: 'Member', factor: 16 },
        { level: '2', name: 'Member', factor: 2 }, { level: 2, name: '', factor: 2 }, new Error('503')]) {
        p = page({ answer });
        await p.sandbox.loadStanding();
        assert.strictEqual(p.card.hidden, false);
        assert.deepStrictEqual(lines(p.body), [unavailable], JSON.stringify(answer && answer.message || answer));
    }

    // Text stays text, long reasons are cut, and a stray field (a balance, someone else) is never drawn.
    p = page({ answer: { level: 3, name: 'Regular', factor: 4, reasons: ['<b>x</b>', 7, 'y'.repeat(300)], next: null,
        balance: 999, subject_id: 'usr_other', email: 'x@example.test' } });
    await p.sandbox.loadStanding();
    const why = p.body.children[1].children.map((c) => c.textContent);
    assert.deepStrictEqual(why, ['<b>x</b>', 'y'.repeat(120)]);
    assert.ok(!/999|usr_other|example/.test(p.body.textContent), 'only the level, why and next');
    assert.ok(!/\$(?!\{)|dollar|money|cash|admin|role/i.test(JS.replace(/\/\*[\s\S]*?\*\//, '') + fixed.replace(/<[^>]*>/g, ' ')), 'no money or role words');

    // An anonymous session asks nothing and shows nothing.
    p = page({ anon: true, answer: await s.view(user()) });
    await p.sandbox.loadStanding();
    assert.strictEqual(p.asked.length, 0);
    assert.strictEqual(p.card.hidden, true);

    console.log('my-standing-card: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
