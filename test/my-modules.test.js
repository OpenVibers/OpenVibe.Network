'use strict';
// T2 step 2: the account hub (/my and its sections) runs from classic deferred scripts in public/js/my/, not one
// inline monolith. my.html loads exactly the module files, boot.js last; no function is declared in two modules.
//   node test/my-modules.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'my.html'), 'utf8');
for (const [, body] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) assert.ok(body.length <= 5000, 'my.html keeps no inline script over 5000 characters');

const files = fs.readdirSync(path.join(pub, 'js', 'my')).filter((f) => f.endsWith('.js')).sort();
// The module map, in load order (public/js/my/…). A part's own scripts load when the part first opens (ask 152 §7,
// core.js MY_PART_SCRIPTS): they are not in the page's tags, and every one of them is in that map.
const modules = ['core.js', 'frame.js', 'tools.js', 'today.js', 'card.js', 'machines.js', 'spare.js', 'access.js', 'themes.js', 'export-status.js', 'profile.js', 'made-up.js', 'username.js', 'standing.js', 'consent.js', 'security.js', 'code-links.js', 'topics.js', 'approvals.js', 'apps.js', 'receipts.js', 'boot.js'];
const withPart = ['emails.js', 'ai-training.js', 'labels.js', 'passkeys.js', 'mfa.js'];
assert.deepStrictEqual(files, [...modules, ...withPart].sort(), 'each module file exists and there is no other');
const coreSrc = fs.readFileSync(path.join(pub, 'js', 'my', 'core.js'), 'utf8');
const partMap = coreSrc.slice(coreSrc.indexOf('const MY_PART_SCRIPTS = {'), coreSrc.indexOf('};', coreSrc.indexOf('const MY_PART_SCRIPTS = {')));
for (const f of withPart) assert.ok(partMap.includes(`'/js/my/${f}'`), `${f} loads with its part`);
const tags = [...html.matchAll(/<script\b([^>]*)\bsrc="\/js\/my\/([^"]+)"([^>]*)><\/script>/g)];
const loaded = tags.map((m) => m[2]);
assert.deepStrictEqual(loaded, modules, 'the loader list is the module files, in order, each once');
assert.strictEqual(loaded.at(-1), 'boot.js', 'boot.js is the last /js/my/ script');
for (const m of tags) assert.ok(/\bdefer\b/.test(m[1] + m[3]) && !/\btype=/.test(m[1] + m[3]), `${m[2]} is a classic deferred script`);

const owner = new Map();
for (const f of files) {
    const src = fs.readFileSync(path.join(pub, 'js', 'my', f), 'utf8');
    for (const [, name] of src.matchAll(/^(?:async\s+)?function\s+([\w$]+)\s*\(/gm)) {
        assert.ok(!owner.has(name), `${name} is declared in both ${owner.get(name)} and ${f}`);
        owner.set(name, f);
    }
}
assert.ok(owner.size > 70, 'the modules declare the hub functions');
// Every section calls these, so they load first.
for (const name of ['_bootstrapFromCookie', 'getAuthToken', 'apiFetch', 'showSection']) assert.strictEqual(owner.get(name), 'core.js', `${name} lives in core.js`);

// Spare usage (plan §AD.37): its box under Your machines, filled by spare.js from OpenVibe.Codes with the person's own
// token (so openvibe.my's connect-src reaches openvibe.codes), built from DOM nodes (task titles are the person's words).
assert.ok(html.includes('id="mc-spare"'), 'the spare usage box is in the Machines section');
const spareJs = fs.readFileSync(path.join(pub, 'js', 'my', 'spare.js'), 'utf8');
assert.ok(!/innerHTML|insertAdjacentHTML/.test(spareJs), 'spare.js never parses text as HTML');
assert.strictEqual(owner.get('loadSpare'), 'spare.js');
assert.ok(/replaceChildren\(\.\.\.\[[\s\S]*?\]\.filter\(Boolean\)\)/.test(spareJs), 'an empty part is left out, never written as "null"');
assert.ok(/https:\/\/openvibe\.codes\/api\/v1\/me\/spare|SP_CODES \+ path/.test(spareJs) && spareJs.includes("'/api/v1/me/spare'"), 'it reads the list from OpenVibe.Codes');
assert.ok(fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8').includes('"https://openvibe.codes",'), 'connect-src reaches openvibe.codes');

// The Approvals section (T2 WS-Z2): its tab, its section and its list, and the module builds rows from DOM nodes, never
// innerHTML (summaries, names and resources come from agents).
assert.ok(html.includes('id="sec-approvals"') && html.includes('id="approvals-list"') && html.includes('class="myf-row" href="#approvals" data-part="approvals"'), 'the Approvals row and section are in my.html');
const approvals = fs.readFileSync(path.join(pub, 'js', 'my', 'approvals.js'), 'utf8');
assert.ok(!/innerHTML|insertAdjacentHTML/.test(approvals), 'approvals.js never parses agent text as HTML');
for (const name of ['loadApprovals', 'decideApproval', 'refreshApprovalsBadge']) assert.strictEqual(owner.get(name), 'approvals.js', `${name} lives in approvals.js`);
const bootSrc = fs.readFileSync(path.join(pub, 'js', 'my', 'boot.js'), 'utf8');
assert.ok(bootSrc.includes('refreshApprovalsBadge()'), 'boot.js shows the waiting count on the tab');
// Signed out (loadUser() redirects to /login), no section loads and no badge is asked for: each would answer 401.
// The App access card's read (GET /admin/review/count?only=grants) is one of them, and boot.js asks it nowhere else.
assert.match(bootSrc, /if \(_signedIn\) \{\s*loadToday\(\);\s*loadReceipts\(\);\s*openInitialSection\(\);\s*refreshApprovalsBadge\(\);\s*refreshAppAccess\(\);\s*\}/, 'signed out, boot.js asks no API (You, today, Receipts and App access included)');
assert.strictEqual(bootSrc.split('refreshAppAccess(').length - 1, 1, 'boot.js reads the App access count only when signed in');
assert.strictEqual(owner.get('refreshAppAccess'), 'approvals.js', 'the App access card lives in approvals.js');
assert.strictEqual(owner.get('loadReceipts'), 'receipts.js', 'the Receipts card lives in receipts.js');
// Topics you follow (topic alerts): the card in Notifications lives in topics.js and builds its rows from DOM nodes (a
// topic slug comes from the address), and profile.js reads it with the other Notifications cards.
const topicsJs = fs.readFileSync(path.join(pub, 'js', 'my', 'topics.js'), 'utf8');
assert.ok(!/innerHTML|insertAdjacentHTML/.test(topicsJs), 'topics.js never parses text as HTML');
for (const name of ['loadTopicFollows', 'drawTopicFollows', 'setTopicFollow', 'offerTopicSignIn']) assert.strictEqual(owner.get(name), 'topics.js', `${name} lives in topics.js`);
assert.ok(html.includes('id="topics-card"') && html.includes('id="topic-list"'), 'the Topics you follow card is in my.html');
assert.strictEqual(owner.get('exportStatusLines'), 'export-status.js', "the data export's missing/cut/complete lines live in export-status.js, loaded before profile.js uses them");
// The host is a SubjectRef object: the row names its id, never "[object Object]"; an anonymous session calls no API.
{
    const vm = require('vm');
    const sandbox = { document: { createElement: () => ({}) }, console };
    vm.createContext(sandbox); vm.runInContext(approvals, sandbox);
    assert.strictEqual(sandbox.approvalsHost({ host: { type: 'app', id: 'app_01' } }), 'app_01');
    assert.strictEqual(sandbox.approvalsHost({ host: 'node-1' }), 'node-1');
    assert.strictEqual(sandbox.approvalsHost({}), '');
    assert.ok(/isAnonSession\(\)/.test(approvals.slice(approvals.indexOf('async function loadApprovals'))), 'loadApprovals checks for an anonymous session first');
}

console.log('my-modules: all checks passed');
