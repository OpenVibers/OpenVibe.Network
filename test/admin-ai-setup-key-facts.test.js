'use strict';
// Plan 35, "Show which saved provider setting was tested" (owner audit 12-08: a test passed on the server's settings
// file key while the key saved in Setup was refused). The AI setup page (public/js/admin/ai-setup.js) shows, from
// OpenVibe.AI's test answer or its problem body, which saved value was sent and its revision, what the provider said
// to it, whether routing can use the provider now, the saved value's state and a staged revision, plus "Key locked".
// The answers are stubbed at the page's api(): a good saved key, a refused one, a locked one and an AI from before.
//   node test/admin-ai-setup-key-facts.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const els = {};
const el = (id) => (els[id] ||= { id, innerHTML: '', textContent: '', className: '', hidden: false, disabled: false, scrollIntoView() {} });
['setup-main', 'setup-steps', 'setup-progress', 'setup-prov-out', 'setup-test-out', 'setup-test-status', 'setup-done-chat', 'setup-test-all'].forEach(el);
let answer = null;          // (path) => a value, or a thrown error
const calls = [];
const toasts = [];
const ctx = {
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    toast(msg, type) { toasts.push([msg, type]); }, console, window: {},
    api: async (p) => { calls.push(p); return answer(p); },
    document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [] },
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'ai-setup.js'), 'utf8')
    + '\n;globalThis.__s = { set: (s) => { aiSetupState = s; }, open: (k) => { aiSetupProviderOpen = k; }, testAiSetupProvider, runAiSetupTest, testAllAiSetup, aiSetupTestHtml };', ctx);
const S = ctx.__s;
const problem = (status, body) => Object.assign(new Error(body.error), { status, body });
const text = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

(async () => {
    S.open('openai');

    // A good key saved in Setup: the revision that saved it, accepted, available, in use, and a staged revision apart.
    answer = () => ({ ok: true, model: 'gpt-mini', latency_ms: 120, tested: { source: 'vault', revision: 7 }, authorization: 'accepted',
        availability: { state: 'available', reason: null }, setup: { active_revision: 9, current: { revision: 7, value: 'in_use' }, staged: { revision: 10 } } });
    await S.testAiSetupProvider('openai');
    let out = text(els['setup-prov-out'].innerHTML);
    assert.match(out, /It answered with gpt-mini in 120 ms/);
    assert.match(out, /Tested The key saved in Setup, revision 7/, 'names the saved revision it sent');
    assert.match(out, /Provider said Accepted/);
    assert.match(out, /Routing now Available/);
    assert.match(out, /Saved in Setup In use, revision 7/);
    assert.match(out, /Staged Revision 10: not in use and not tested/, 'a staged revision is named apart and never as tested');
    assert.match(els['setup-prov-out'].innerHTML, /<dd class="is-ok">Accepted<\/dd>/);

    // The settings file's key, with the provider partly paused: never shown as a key saved in Setup.
    answer = () => ({ ok: true, tested: { source: 'env', revision: null }, authorization: 'accepted',
        availability: { state: 'limited', reason: '1 of 2 models paused (<b>x</b>)' }, setup: { current: { revision: null, value: 'not_saved' }, staged: null } });
    await S.testAiSetupProvider('openai');
    out = text(els['setup-prov-out'].innerHTML);
    assert.match(out, /Tested The server settings file key, not one saved in Setup/);
    assert.match(out, /Routing now Limited: 1 of 2 models paused \(<b>x<\/b>\)/, 'availability is its own line, with its reason');
    assert.ok(!/<b>/.test(els['setup-prov-out'].innerHTML), "AI's words are escaped");
    assert.match(out, /Saved in Setup No key saved/);
    assert.ok(!/Staged/.test(out));

    // 409 setup.key_locked: "Key locked", nothing sent, the locked revision named, availability still shown.
    answer = () => { throw problem(409, { code: 'setup.key_locked', error: 'the OpenAI key saved in Setup (revision 5) does not open, so nothing was tested; enter the key again',
        tested: { source: null, revision: null }, authorization: 'unknown', availability: { state: 'unavailable', reason: 'it is disabled in the provider list' },
        setup: { active_revision: 6, current: { revision: 5, value: 'locked' }, staged: null } }); };
    await S.testAiSetupProvider('openai');
    out = text(els['setup-prov-out'].innerHTML);
    assert.match(out, /^Key locked: the OpenAI key saved in Setup \(revision 5\) does not open/);
    assert.match(out, /Tested Nothing: no key was sent/);
    assert.ok(!/Provider said/.test(out), 'no provider answer is claimed when nothing was sent');
    assert.match(out, /Routing now Unavailable: it is disabled in the provider list/);
    assert.match(out, /Saved in Setup Key locked \(revision 5\): it does not open. Enter the key again./);

    // A key changed while it ran: which value was sent is unknown, not "nothing".
    answer = () => { throw problem(409, { code: 'setup.key_changed', error: 'the OpenAI key changed while it was tested', tested: { source: null, revision: null }, authorization: 'unknown' }); };
    await S.testAiSetupProvider('openai');
    assert.match(text(els['setup-prov-out'].innerHTML), /Tested Unknown: the key changed while it ran/);

    // An AI from before this change: its answer has none of the fields, and the page claims none of them.
    answer = () => ({ ok: true, model: 'gpt-mini', latency_ms: 80 });
    await S.testAiSetupProvider('openai');
    assert.strictEqual(els['setup-prov-out'].innerHTML, 'It answered with gpt-mini in 80 ms.');
    answer = () => { throw problem(502, { code: 'setup.test_failed', error: 'no answer' }); };
    await S.testAiSetupProvider('openai');
    assert.strictEqual(els['setup-prov-out'].innerHTML, 'It did not answer: no answer');

    // Two Tests at once: the first one's late answer never replaces the second's, nor shows on another provider.
    let release;
    answer = () => new Promise((resolve) => { release = () => resolve({ ok: true, model: 'old', tested: { source: 'vault', revision: 3 }, authorization: 'refused' }); });
    const first = S.testAiSetupProvider('openai');
    const firstRelease = release;
    answer = () => ({ ok: true, model: 'new', tested: { source: 'vault', revision: 4 }, authorization: 'accepted' });
    await S.testAiSetupProvider('openai');
    firstRelease();
    await first;
    out = text(els['setup-prov-out'].innerHTML);
    assert.match(out, /with new/);
    assert.match(out, /revision 4/);
    assert.ok(!/revision 3/.test(out), 'the late answer is dropped');
    answer = () => new Promise((resolve) => { release = () => resolve({ ok: true, model: 'late', tested: { source: 'vault', revision: 3 }, authorization: 'accepted' }); });
    const left = S.testAiSetupProvider('openai');
    S.open('gemini');
    els['setup-prov-out'].innerHTML = '';
    release();
    await left;
    assert.strictEqual(els['setup-prov-out'].innerHTML, '', 'an answer for a provider no longer open is not shown on the open one');

    // A job's test that answered through another provider while this key was refused does not say "It works".
    const step = { id: 'chat', name: 'Chat and writing', ready: true, state: 'ready', route: 'default.chat',
        recommended: { provider: 'openai', model: 'gpt-mini', label: 'GPT mini', price: { text: '$' } }, alternatives: [] };
    const refused = { ok: true, provider: 'openrouter', model: 'gpt-mini', latency_ms: 90, answer: { text: 'hi' }, tested: { source: 'vault', revision: 8 },
        authorization: 'refused', availability: { state: 'available', reason: null }, setup: { current: { revision: 8, value: 'in_use' }, staged: null } };
    let html = S.aiSetupTestHtml(step, refused);
    assert.match(html, /<strong>It answered, but the key was refused<\/strong>/);
    assert.match(html, /class="setup-result bad"/);
    assert.match(text(html), /Tested The key saved in Setup, revision 8 Provider said Refused/);
    html = S.aiSetupTestHtml(step, { ...refused, authorization: 'unknown' });
    assert.match(html, /<strong>It answered, but the key is not proven<\/strong>/);
    assert.match(text(html), /Provider said Not proven/);
    assert.match(S.aiSetupTestHtml(step, { ...refused, authorization: 'accepted' }), /<strong>It works<\/strong>/);
    assert.match(S.aiSetupTestHtml(step, { ok: true, provider: 'openai', model: 'gpt-mini', answer: { text: 'hi' } }), /<strong>It works<\/strong>/, 'an AI from before still says It works');

    // The job's test refused with setup.key_locked: "Key locked" and the locked revision.
    S.set({ steps: [step], summary: { total: 1, ready: 1 }, defaults: [] });
    answer = () => { throw problem(409, { code: 'setup.key_locked', error: 'the OpenAI key saved in Setup (revision 5) does not open, so nothing was tested; enter the key again',
        tested: { source: null, revision: null }, authorization: 'unknown', setup: { current: { revision: 5, value: 'locked' }, staged: { revision: 6 } } }); };
    await S.runAiSetupTest('chat');
    out = text(els['setup-test-out'].innerHTML);
    assert.match(els['setup-test-out'].innerHTML, /<strong>Key locked<\/strong>/);
    assert.match(out, /Saved in Setup Key locked \(revision 5\)/);
    assert.match(out, /Staged Revision 6: not in use and not tested/);
    assert.ok(!/Check the key, that the provider/.test(out));

    // Test every ready job: each row says the revision it tested and what the provider said, in a few words.
    answer = () => refused;
    await S.testAllAiSetup();
    assert.strictEqual(els['setup-done-chat'].textContent, 'Answered in 90 ms · revision 8 refused');
    assert.strictEqual(els['setup-done-chat'].className, 'setup-done-out bad');
    answer = () => { throw problem(409, { code: 'setup.key_locked', error: 'the OpenAI key saved in Setup (revision 5) does not open', tested: { source: null, revision: null }, setup: { current: { revision: 5, value: 'locked' } } }); };
    await S.testAllAiSetup();
    assert.strictEqual(els['setup-done-chat'].textContent, 'the OpenAI key saved in Setup (revision 5) does not open · key locked');
    answer = () => ({ ok: true, latency_ms: 40 });
    await S.testAllAiSetup();
    assert.strictEqual(els['setup-done-chat'].textContent, 'Answered in 40 ms');
    assert.strictEqual(els['setup-done-chat'].className, 'setup-done-out ok', 'an AI from before still passes');
    assert.deepStrictEqual(toasts.at(-1), ['All 1 ready jobs answered', undefined]);

    // A key saved while the job's test ran: which value was sent is unknown, never "nothing tested".
    answer = () => { throw problem(409, { code: 'setup.key_changed', error: 'the OpenAI key changed while it was tested', tested: { source: null, revision: null }, authorization: 'unknown' }); };
    await S.testAllAiSetup();
    assert.strictEqual(els['setup-done-chat'].textContent, 'the OpenAI key changed while it was tested · key changed while it ran');
    assert.ok(!/nothing tested/.test(els['setup-done-chat'].textContent));

    // An answer whose key was refused is not a passed job: the toast does not say every job answered.
    answer = () => refused;
    toasts.length = 0;
    await S.testAllAiSetup();
    assert.deepStrictEqual(toasts.at(-1), ['0 answered, 1 failed', 'warning'], 'a refused key is counted as failed');

    // An answer whose key the provider neither accepted nor refused is not shown as a success.
    answer = () => ({ ...refused, authorization: 'unknown' });
    await S.testAllAiSetup();
    assert.strictEqual(els['setup-done-chat'].textContent, 'Answered in 90 ms · revision 8 not proven');
    assert.strictEqual(els['setup-done-chat'].className, 'setup-done-out', 'not proven is not painted as working');
    answer = () => ({ ...refused, authorization: 'accepted' });
    await S.testAllAiSetup();
    assert.strictEqual(els['setup-done-chat'].className, 'setup-done-out ok');

    console.log('admin-ai-setup-key-facts: tested revision, provider answer, routing, saved and staged state, Key locked, late answers dropped');
})().catch((err) => { console.error(err); process.exit(1); });
