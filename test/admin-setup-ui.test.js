'use strict';
// The Setup tab's words and the glossary in the browser scripts (public/js/admin/setup.js, public/js/admin/glossary.js;
// OWNER-SETUP-AND-ADMIN-CLARITY-DESIGN, 2026-11-07): the counted summary, each state as a sentence, the glossary's
// words with their "What does this mean?" links, and the owner-only tab in public/js/admin/core.js.
//   node test/admin-setup-ui.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const ctx = {
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    timeAgo: () => '5m ago', currentUser: null, console,
    document: { addEventListener() {} }, location: { hash: '' },
};
vm.createContext(ctx);
// glossary.js, ai.js (paiUsd) and setup.js in their load order, as admin.html loads them.
vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js')
    + '\n;globalThis.__s = { setupSummary, setupStateLine, setupFor, glossaryLink, GLOSSARY, setupAgentProvider, SETUP_STATE,'
    + ' setupTestVerdict: typeof setupTestVerdict === \'function\' ? setupTestVerdict : null, setupAgentOutcome: typeof setupAgentOutcome === \'function\' ? setupAgentOutcome : null };', ctx);
const S = ctx.__s;

// ── The counted summary, in the design's words ──
assert.strictEqual(S.setupSummary({ needed: 6, not_working: 2, connected: 31, optional: 0 }), '6 things need you · 2 not working · 31 connected');
assert.strictEqual(S.setupSummary({ needed: 1, not_working: 0, connected: 4, optional: 3 }), '1 thing needs you · 0 not working · 4 connected · 3 optional');
assert.strictEqual(S.setupSummary({ needed: 0, not_working: 0, untested: 2, connected: 4, optional: 0 }), '0 things need you · 0 not working · 2 not tested · 4 connected',
    'saved keys with no passed test are counted apart from the connected ones (plan 332)');

// ── Each state is a sentence ──
const key = { kind: 'key', secret: true, testable: true };
assert.strictEqual(S.setupStateLine({ ...key, state: 'needed', required_for: 'Card payments' }), 'Needed for card payments.');
assert.strictEqual(S.setupStateLine({ ...key, state: 'needed', required_for: 'GPUs for rent' }), 'Needed for GPUs for rent.', 'an acronym keeps its capitals');
assert.strictEqual(S.setupStateLine({ ...key, state: 'optional' }), '', 'optional says nothing: the chip says it (12-05)');
// The day a key was set leaves out the year only when it is this year (setupDay). The fixture takes this year from the
// same clock the script reads, so the test does not turn red on 1 January; the previous year carries its year.
const thisYear = new vm.Script('new Date().getFullYear()').runInContext(ctx);
assert.strictEqual(S.setupStateLine({ ...key, state: 'not_working', set: true, hint: 'WXYZ', set_at: `${thisYear}-11-07`, last_test: { passed: false, message: 'Telegram answered 401', at: 'x' } }),
    '••••WXYZ · set Nov 7 · test failed 5m ago: Telegram answered 401');
assert.strictEqual(S.setupStateLine({ ...key, state: 'not_working', set: true, hint: 'WXYZ', set_at: `${thisYear - 1}-11-07`, last_test: { passed: false, message: 'Telegram answered 401', at: 'x' } }),
    `••••WXYZ · set Nov 7, ${thisYear - 1} · test failed 5m ago: Telegram answered 401`);
assert.strictEqual(S.setupStateLine({ ...key, state: 'connected', set: true, hint: 'a1b2', last_test: null }), '••••a1b2 · not tested yet');
assert.strictEqual(S.setupStateLine({ ...key, state: 'untested', set: true, hint: 'a1b2', last_test: null }), '••••a1b2 · saved, not tested yet: press Test');
assert.strictEqual(S.SETUP_STATE.untested.label, 'Not tested', 'its own chip, not Connected');
assert.match(S.GLOSSARY.find((g) => g.id === 'setup-states').text, /Not tested means it is saved but no test has passed yet/);
assert.strictEqual(S.setupStateLine({ kind: 'key', state: 'connected', set: true, pinned: true, pin_env: 'NPM_TOKEN', secret: true, last_test: null }), 'From the server\'s settings file (NPM_TOKEN)');
assert.strictEqual(S.setupStateLine({ kind: 'key', state: 'connected', set: true, value: false, type: 'boolean' }), 'Off', 'a switch says on or off, not true or false');
assert.strictEqual(S.setupStateLine({ kind: 'key', state: 'connected', set: true, value: 2500000000, unit: 'nano_usd' }), 'Set to $2.5');
assert.strictEqual(S.setupStateLine({ kind: 'task', state: 'connected', done: { at: '2026-11-07', by: 'goosely' } }), 'Done on 2026-11-07 by @goosely.');
assert.strictEqual(S.setupStateLine({ kind: 'task', state: 'needed', required_for: 'Safe harbour for what people upload' }), 'Needed for safe harbour for what people upload.');
assert.ok(!/undefined|null|true|false/.test(S.setupStateLine({ ...key, state: 'connected', set: true, last_test: { passed: true, at: 'x', message: 'ok' } })));

// ── The glossary: the words the design names, each with a line, and the link next to a word ──
const ids = S.GLOSSARY.map((g) => g.id);
for (const id of ['credits', 'byok', 'resale', 'cache', 'quota', 'workflow']) assert.ok(ids.includes(id), `the glossary explains ${id}`);
// A machine word may appear only quoted, as the name the owner will meet elsewhere ("KEK" in the env file).
for (const g of S.GLOSSARY) assert.ok(g.word && g.text.length >= 60 && !/\b(KEK|circuit|stub|Mtok)\b/.test(g.text.replace(/"[^"]*"/g, '')), `${g.id} is explained in plain words`);
assert.strictEqual(new Set(ids).size, ids.length, 'each word once');
assert.strictEqual(S.glossaryLink('credits'), '<a class="ov-what" href="#" role="button" data-glossary="credits">What does this mean?</a>');
assert.strictEqual(S.glossaryLink('nope'), '', 'no link for a word the glossary does not have');

// ── Setup is an owner-only tab (public/js/admin/core.js) ──
const core = read('core.js');
assert.match(core.match(/const OWNER_ONLY_TABS = new Set\(\[[^\]]*\]\)/)[0], /'setup'/);
assert.ok(!/OWNER_ONLY_TABS = new Set\(\[[^\]]*'glossary'/.test(core), 'the glossary is for every admin');
// A key's input is built as a DOM node, never in an HTML string, and is cleared after a save.
const setup = read('setup.js');
// Provider balances are shown in three labeled groups: verified, estimated and unread.
assert.match(setup, /groups = \[\['verified', 'Verified'\], \['estimated', 'Estimated'\], \['unread', 'Unread'\]\]/);
assert.match(setup, /group\.setAttribute\('data-basis', basis\)/);
assert.match(setup, /title\.textContent = label \+ ': '/);

assert.ok(!/<input[^>]*type="password"/.test(setup), 'no password input in an HTML string');
assert.match(setup, /if \(isSecret\) input\.value = '';/, 'the key is cleared whatever happened');
// "Let my agent do it" (plan §AB.44) only on a key row of a provider the agent can make a key for, with its page.
const keyRow = { secret: true, get_it_at: 'https://platform.deepseek.com/api_keys', key: 'deepseek_api_key', namespace: 'ai.keys', title: 'DeepSeek key' };
assert.strictEqual(S.setupAgentProvider(keyRow), 'deepseek');
assert.strictEqual(S.setupAgentProvider({ ...keyRow, key: 'moonshot_key', title: 'Moonshot key' }), 'kimi', 'by another name');
assert.strictEqual(S.setupAgentProvider({ ...keyRow, secret: false }), null, 'not a key');
assert.strictEqual(S.setupAgentProvider({ ...keyRow, get_it_at: '' }), null, 'no page to make it on');
assert.strictEqual(S.setupAgentProvider({ ...keyRow, key: 'cloudflare_token', title: 'Cloudflare token' }), null, 'a provider the agent cannot read');
assert.match(setup, /setupButton\('Let my agent do it', 'agent'\)/);
// The agent's screen beside the step (plan §AB.44): "Watch it work" opens a panel on this page, read every two seconds
// through Network's own routes; its page is one tap away for taking over, and Escape or × closes the panel.
assert.match(setup, /watch\.addEventListener\('click', \(\) => setupDeskOpen\(row, grant\)\)/, 'Watch it work opens the panel here');
assert.ok(!/watch\.target = '_blank'/.test(setup), 'not another tab');
assert.match(setup, /'\/api\/admin\/setup\/grants\/agent\/' \+ encodeURIComponent\(task\)/, 'the task through Network');
assert.match(setup, /'\/still'/, 'and its desk picture');
assert.match(setup, /textContent = 'Take over on its page'/, 'taking over on the agent\'s page');
assert.match(setup, /e\.key === 'Escape'\) setupDeskClose\(\)/, 'Escape closes it');
// ── result-and-rotation (plan 332): a Test says it works only for the current committed result; the agent's save is
//    "saved" only on the grant's receipt, never because a key being replaced was set already ──
assert.strictEqual(typeof S.setupTestVerdict, 'function', 'the Test answer is judged against the row read after it');
const AT = '2026-12-22T10:00:00.000Z';
const ran = { ok: true, passed: true, outcome: 'passed', current: true, message: 'Telegram knows the bot.', tested_at: AT };
const connectedNow = { state: 'connected', last_test: { passed: true, at: AT } };
assert.deepStrictEqual({ ...S.setupTestVerdict(ran, connectedNow) }, { text: 'It works: Telegram knows the bot.', tone: 'ok' }, 'its own current pass');
assert.strictEqual(S.setupTestVerdict({ ...ran, current: false }, connectedNow).tone, 'muted', 'the key changed during the test: no success');
assert.match(S.setupTestVerdict({ ...ran, current: false }, connectedNow).text, /changed while it was being tested/);
assert.strictEqual(S.setupTestVerdict(ran, { state: 'connected', last_test: { passed: true, at: '2026-12-22T10:05:00.000Z' } }).tone, 'muted', 'a result a newer test retired is not this success');
assert.strictEqual(S.setupTestVerdict(ran, { state: 'untested', last_test: null }).tone, 'muted', 'a row still Not tested shows no success');
assert.strictEqual(S.setupTestVerdict(ran, null).tone, 'muted', 'a checklist that could not be read shows no success');
assert.strictEqual(S.setupTestVerdict({ ...ran, passed: false, outcome: 'unverified', message: 'The test did not finish in 15 seconds.' }, { state: 'connected', last_test: { passed: true, at: 'x' } }).tone, 'muted', 'could not tell is neither');
assert.deepStrictEqual({ ...S.setupTestVerdict({ ...ran, passed: false, outcome: 'failed', message: '401' }, { state: 'not_working', last_test: { passed: false, at: AT } }) }, { text: 'It did not work: 401', tone: 'bad' });
assert.strictEqual(S.setupStateLine({ ...key, state: 'untested', set: true, hint: 'a1b2', last_test: { passed: false, unverified: true, message: 'The test did not finish in 15 seconds.', at: 'x' } }),
    '••••a1b2 · the test 5m ago could not tell: The test did not finish in 15 seconds. · press Test again');
assert.strictEqual(typeof S.setupAgentOutcome, 'function', 'the agent notice reads the grant receipt');
const rotating = { set: true, state: 'connected', last_test: { passed: true, at: 'x' } };   // the old key, still in place
for (const pending of ['live', 'saving', undefined]) assert.strictEqual(S.setupAgentOutcome(pending, rotating), null, `a ${pending} grant is not saved yet, even with the row set`);
assert.deepStrictEqual({ ...S.setupAgentOutcome('spent', { set: true, state: 'untested', last_test: null }) }, { text: 'Saved by your agent. It is not tested yet: press Test to check it works.', tone: 'muted' });
assert.strictEqual(S.setupAgentOutcome('spent', rotating).tone, 'ok', 'saved and tested');
assert.strictEqual(S.setupAgentOutcome('save_failed', rotating).tone, 'bad');
assert.strictEqual(S.setupAgentOutcome('expired', rotating).tone, 'muted');
assert.match(setup, /api\('\/api\/admin\/setup\/grants\/' \+ encodeURIComponent\(grant\.ref\)\)/, 'it polls the grant\'s receipt');
assert.ok(!/now\.set && \(now\.state === 'connected' \|\| now\.state === 'untested'\)/.test(setup), 'never the row state alone');
console.log('admin-setup-ui: the summary, the states, the glossary and the owner-only tab read as designed');
