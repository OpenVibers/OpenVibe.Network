'use strict';
// /admin/ai/setup (2026-12-24, plan new 305, "show worker health and delivery evidence together"): each recommended
// offer says Working or Failing only from evidence (AI's open circuit, a real test on the page with the key it has now),
// "Not checked" otherwise; the route's run count never vouches for one offer (it counts a previous pick, a fallback and
// the stub alike). "Use the recommended set" lists the routed jobs it kept with AI's reason and names the offer AI wrote,
// and the Guide's twin of that button says the same instead of "Saved" (and "Saved" when every routed job is filled).
//   node test/admin-ai-setup-health.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const els = {};
const el = (id) => (els[id] ||= { id, innerHTML: '', textContent: '', className: '', disabled: false, hidden: false, scrollIntoView() {} });
['setup-main', 'setup-steps', 'setup-progress', 'setup-test-out', 'setup-test-status'].forEach(el);
const calls = [];
const toasts = [];
let answer = async () => ({});
const ctx = {
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    toast: (m, kind) => toasts.push([m, kind]),
    api: async (url, o) => { calls.push([(o && o.method) || 'GET', url]); if (url === '/api/admin/ai/setup') return STATE(); return answer(url, o); },
    console, window: {}, Date,
    document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [], addEventListener() {} },
};
const offer = (provider, model, o = {}) => ({ provider, provider_name: provider, model, label: model, price: { text: 'free' }, configured: true, ...o });
const deepseek = offer('deepseek', 'deepseek-flash', { key_hint: { last4: 'ds01', set_at: '2026-12-01T10:00:00Z' } });
const gemini = offer('gemini', 'gemini-flash', { key_hint: { last4: 'gm01', set_at: '2026-12-02T10:00:00Z' } });
const flux = offer('cloudflare', 'flux-1', { configured: false });
let STATE = () => ({
    steps: [
        // The route's pick, a key, nothing failing, and the route answered 41 times in 30 days: still not checked.
        { id: 'chat', name: 'Chat and writing', ready: true, state: 'ready', route: 'default.chat', recommended: deepseek, alternatives: [],
            offers: [deepseek, gemini], failing_offers: [], current: { provider: 'deepseek', model: 'deepseek-flash' }, spend: { calls_30d: 41 } },
        // Gemini's circuit is open while another offer answers: the step is ready, its recommended offer is failing.
        { id: 'vision', name: 'Vision', ready: true, state: 'ready', route: 'default.vision', recommended: gemini, alternatives: [],
            offers: [gemini, deepseek], failing_offers: [{ provider: 'gemini', model: null }], current: { provider: 'gemini', model: 'gemini-flash' }, spend: { calls_30d: 9 } },
        // No key yet and no route answer: nothing to vouch for, no pill.
        { id: 'image', name: 'Pictures', ready: false, state: 'not_set', route: 'default.image', recommended: flux, alternatives: [],
            offers: [], failing_offers: [], current: { provider: null, model: null }, spend: { calls_30d: 0 } },
        // A job with no route to fill.
        { id: 'search', name: 'Web search', ready: false, state: 'not_set', route: null, recommended: offer('searxng', 'searxng', { keyless: true }), alternatives: [],
            offers: [], failing_offers: [], current: { provider: null, model: null }, spend: { calls_30d: 0 } },
    ],
    summary: { total: 4, ready: 2 }, defaults: [],
});
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'ai-setup.js'), 'utf8')
    + '\n;globalThis.__s = { set: (s) => { aiSetupState = s; }, state: () => aiSetupState, step: () => aiSetupStep, renderAiSetup, selectAiSetupStep, aiSetupOfferHealth, applyAiSetupRecommended, runAiSetupTest, testAllAiSetup, aiSetupFillKept, forget: () => { aiSetupTested = {}; aiSetupFill = null; } };', ctx);
const S = ctx.__s;
const step = (id) => S.state().steps.find((s) => s.id === id);
S.set(STATE());

(async () => {
    // 1. Health from evidence only. The route's 41 answers may all be a previous pick's, a fallback's or the stub's.
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), null, 'the route\'s run count does not vouch for its pick');
    assert.strictEqual(S.aiSetupOfferHealth(step('vision'), gemini), 'failing', 'an open circuit on that provider fails, even on a ready step');
    assert.strictEqual(S.aiSetupOfferHealth(step('image'), flux), null, 'no key, no answers: not known');
    // The route answered, but not with this offer: it is not vouched for.
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), gemini), null, 'an offer that is not the pick is not working by the route');
    // Every offer on the route failing (AI then lists none of them apart): failing.
    assert.strictEqual(S.aiSetupOfferHealth({ ...step('chat'), state: 'failing', failing_offers: [] }, deepseek), 'failing');
    // No answers in 30 days (or a count AI could not read, which it reports as 0) is not proof of working.
    assert.strictEqual(S.aiSetupOfferHealth({ ...step('chat'), spend: { calls_30d: 0 } }, deepseek), null);
    // An older OpenVibe.AI without failing_offers/offers: never "working".
    const old = { ...step('chat') }; delete old.failing_offers; delete old.offers;
    assert.strictEqual(S.aiSetupOfferHealth(old, deepseek), null, 'a release without the fields says nothing');

    // The step card wears the pill beside the recommended offer.
    S.selectAiSetupStep('vision');
    assert.match(els['setup-main'].innerHTML, /setup-rec-top[\s\S]*data-health="failing"[\s\S]*<\/div>\s*<h4>gemini/, 'Failing beside Vision\'s recommended offer');
    S.selectAiSetupStep('chat');
    assert.match(els['setup-main'].innerHTML, /data-health="unknown">Not checked/, 'the pick nobody tested here is not checked');

    // 2. A real test on the page vouches for what answered, a stub or a fallback does not vouch for the offer asked.
    const quiet = { ...step('chat'), id: 'quiet', spend: { calls_30d: 0 } };
    S.state().steps.push(quiet);
    S.set({ ...S.state() });
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash', synthetic: true });
    S.selectAiSetupStep('quiet');
    await S.runAiSetupTest('quiet');
    assert.strictEqual(S.aiSetupOfferHealth(quiet, deepseek), null, 'a stub answer is not delivery');
    answer = async () => ({ ok: true, provider: 'gemini', model: 'gemini-flash' });
    S.set({ ...STATE(), steps: [...STATE().steps, quiet] });
    S.selectAiSetupStep('quiet');
    await S.runAiSetupTest('quiet');
    assert.strictEqual(S.aiSetupOfferHealth(quiet, deepseek), null, 'a fallback that answered vouches only for itself');
    assert.strictEqual(S.aiSetupOfferHealth(quiet, gemini), 'working');

    // pass-then-failure-replaces-health: a test that answered, then one that failed, is a failure now. The card is
    // drawn again so "It did not work" never sits beside "Working".
    S.set(STATE());
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash' });
    S.selectAiSetupStep('chat');
    await S.runAiSetupTest('chat');
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), 'working');
    assert.match(els['setup-main'].innerHTML, /data-health="working"/);
    answer = async () => { throw Object.assign(new Error('deepseek answered 401'), { status: 502 }); };
    await S.runAiSetupTest('chat');
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), 'test-failed', 'the latest test failed: not working');
    assert.doesNotMatch(els['setup-main'].innerHTML, /data-health="working"/, 'no Working beside the failure');
    assert.match(els['setup-main'].innerHTML, /data-health="test-failed"[^<]*<i[^>]*><\/i> Last test failed/);
    assert.match(els['setup-test-out'].innerHTML, /It did not work[\s\S]*deepseek answered 401/);
    // A stub after a pass is no evidence for the offer: its earlier pass goes.
    S.set({ ...STATE(), steps: [...STATE().steps, quiet] });
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash' });
    S.selectAiSetupStep('quiet');
    await S.runAiSetupTest('quiet');
    assert.strictEqual(S.aiSetupOfferHealth(quiet, deepseek), 'working');
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash', synthetic: true });
    S.set({ ...STATE(), steps: [...STATE().steps, quiet] });
    await S.runAiSetupTest('quiet');
    assert.strictEqual(S.aiSetupOfferHealth(quiet, deepseek), null, 'a stub after a pass leaves it not checked');
    // An answer whose key the provider refused (plan 35) fails the offer over an earlier pass; "not proven" is no proof.
    S.set(STATE());
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash' });
    S.selectAiSetupStep('chat');
    await S.runAiSetupTest('chat');
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash', tested: { source: 'vault', revision: 2 }, authorization: 'refused' });
    await S.runAiSetupTest('chat');
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), 'test-failed', 'a refused key is not working');
    assert.doesNotMatch(els['setup-main'].innerHTML, /data-health="working"/);
    S.set({ ...STATE(), steps: [...STATE().steps, quiet] });
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash', tested: { source: 'vault', revision: 2 }, authorization: 'accepted' });
    S.selectAiSetupStep('quiet');
    await S.runAiSetupTest('quiet');
    assert.strictEqual(S.aiSetupOfferHealth(quiet, deepseek), 'working', 'an accepted key vouches');
    S.set({ ...STATE(), steps: [...STATE().steps, quiet] });
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash', tested: { source: 'vault', revision: 2 } });
    await S.runAiSetupTest('quiet');
    assert.strictEqual(S.aiSetupOfferHealth(quiet, deepseek), null, 'a key neither accepted nor refused is not checked');
    // Testing every ready job: a failure there replaces the pass too.
    S.set(STATE());
    answer = async () => { throw new Error('the route timed out'); };
    await S.testAllAiSetup();
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), 'test-failed');
    answer = async () => ({ ok: true, provider: 'deepseek', model: 'deepseek-flash' });
    await S.testAllAiSetup();
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), 'working', 'a later answer replaces the failure');

    // The key a test ran with: replaced (anywhere: a new hint) or removed after it, the test no longer speaks for it.
    const rekeyed = { ...deepseek, key_hint: { last4: 'ds02', set_at: '2026-12-24T09:00:00Z' } };
    assert.strictEqual(S.aiSetupOfferHealth({ ...step('chat'), recommended: rekeyed, key_hint: rekeyed.key_hint }, rekeyed), null, 'a new key is not the one that passed');
    const unkeyed = { ...deepseek, key_hint: null, configured: false };
    assert.strictEqual(S.aiSetupOfferHealth({ ...step('chat'), recommended: unkeyed, key_hint: null }, unkeyed), null, 'a removed key is not working');
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), 'working', 'the same key still is');
    // A failure with the old key is not the new key's either: not checked, not "Last test failed".
    answer = async () => { throw new Error('deepseek answered 401'); };
    S.selectAiSetupStep('chat');
    await S.runAiSetupTest('chat');
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), deepseek), 'test-failed');
    assert.strictEqual(S.aiSetupOfferHealth({ ...step('chat'), recommended: rekeyed, key_hint: rekeyed.key_hint }, rekeyed), null, 'a new key after a failure is not checked');
    // The key replaced while the test ran: the page reads the setup again after it, and the pass is the old key's.
    const plain = STATE;
    const swap = (o) => (o.provider === 'deepseek' ? rekeyed : o);
    answer = async () => {
        STATE = () => { const st = plain(); st.steps = st.steps.map((x) => ({ ...x, recommended: swap(x.recommended), offers: x.offers.map(swap) })); return st; };
        return { ok: true, provider: 'deepseek', model: 'deepseek-flash' };
    };
    await S.runAiSetupTest('chat');
    assert.strictEqual(S.aiSetupOfferHealth(step('chat'), rekeyed), null, 'a key set while the test ran is not checked');
    assert.doesNotMatch(els['setup-main'].innerHTML, /data-health="working"/);
    STATE = plain;
    S.forget();

    // 3. "Use the recommended set": the jobs it kept, with AI's reasons; two taps send one request.
    S.set(STATE());
    S.selectAiSetupStep('start');
    calls.length = 0; toasts.length = 0;
    let release;
    answer = (url) => (url === '/api/admin/ai/setup/recommended'
        ? new Promise((r) => { release = () => r({ ok: true, applied: [{ step: 'chat', ok: true }, { step: 'vision', ok: true }, { step: 'image', ok: false, error: 'no route' }] }); })
        : {});
    const first = S.applyAiSetupRecommended();
    const second = S.applyAiSetupRecommended();
    assert.match(els['setup-main'].innerHTML, /disabled><i class="fa-solid fa-check"><\/i> Use the recommended set/, 'the button is off while it runs');
    release();
    await Promise.all([first, second]);
    assert.strictEqual(calls.filter(([m, u]) => m === 'POST' && u === '/api/admin/ai/setup/recommended').length, 1, 'one fill, not two');
    const start = els['setup-main'].innerHTML;
    assert.match(start, /2 filled, 1 kept as they were/, 'Web search has no route: the fill never fills it, it is not kept either');
    assert.match(start, /data-step="image"[\s\S]*?Kept: This job has no route yet/, 'AI\'s reason, in words');
    assert.doesNotMatch(start, /data-step="search"/);
    assert.match(start, /data-step="chat"[\s\S]*?data-health="unknown"[\s\S]*?Filled/, 'filled, and the route\'s old answers do not vouch for it');
    assert.match(start, /data-step="vision"[\s\S]*?data-health="failing"[\s\S]*?Filled/, 'filled with a failing offer says both');
    assert.match(start, /onclick="applyAiSetupRecommended\(\)" ><i/, 'the button is back on after it');
    assert.match(toasts[0][0], /filled 2; 1 kept/);
    // A routed job AI does not mention is kept, not filled.
    assert.deepStrictEqual(S.aiSetupFillKept({ ok: true, applied: [{ step: 'chat', ok: true }] }, STATE().steps).map((k) => [k.id, k.reason]),
        [['vision', 'OpenVibe.AI did not say it filled this job'], ['image', 'OpenVibe.AI did not say it filled this job']]);

    // An answer without `applied`, or a lost one, is not "all saved".
    assert.strictEqual(S.aiSetupFillKept({ ok: true }, STATE().steps), null);
    answer = async () => ({ ok: true });
    await S.applyAiSetupRecommended();
    assert.match(els['setup-main'].innerHTML, /OpenVibe.AI did not say which jobs it filled/);
    answer = async () => { throw new Error('OpenVibe.AI did not answer; try again in a moment'); };
    S.set(STATE());
    await S.applyAiSetupRecommended();
    assert.match(els['setup-main'].innerHTML, /OpenVibe.AI did not say which jobs it filled/, 'a lost answer may have filled some');

    // What AI wrote is what the row names: Decisions gets its route's own model, not the recommended Gemini Decision 1.
    const decide = { id: 'decide', name: 'Decisions', ready: true, state: 'ready', route: 'decide.fallback', recommended: offer('gemini', 'gemini-decision-1', { label: 'Gemini Decision 1' }),
        alternatives: [deepseek], options: [deepseek], offers: [deepseek], failing_offers: [], current: { provider: 'gemini', model: 'gemini-flash' }, spend: { calls_30d: 0 } };
    const before = STATE; STATE = () => ({ ...before(), steps: [decide] });
    S.set(STATE());
    answer = async () => ({ ok: true, applied: [{ step: 'decide', ok: true, route: 'decide.fallback', version: 4, provider: 'deepseek', model: 'deepseek-flash' }] });
    await S.applyAiSetupRecommended();
    STATE = before;
    const row = (els['setup-main'].innerHTML.match(/data-step="decide"[\s\S]*?<\/li>/) || [''])[0];
    assert.match(row, /deepseek · deepseek-flash/, 'the row names the model AI wrote');
    assert.doesNotMatch(row, /Gemini Decision 1/, 'not the one it did not write');
    S.set(STATE());

    // 4. The twin: the Guide's "Use the recommended model for every job" says what was kept.
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'guide.js'), 'utf8')
        + '\n;guideRead = async () => {}; guideDraw = () => {}; guideData = { ai: __s.state() }; globalThis.__g = { guideApply };', ctx);
    toasts.length = 0;
    answer = async () => ({ ok: true, applied: [{ step: 'chat', ok: true }, { step: 'vision', ok: true }, { step: 'image', ok: false, error: 'choose flux-1 from the list for Pictures' }] });
    await ctx.__g.guideApply({ recommended: { apply: { type: 'ai-recommended' } } }, { disabled: false });
    assert.match(toasts[0][0], /^Partly saved\. Pictures kept: choose flux-1 from the list for Pictures$/);
    assert.strictEqual(toasts[0][1], 'error');
    // Every job with a route filled: "Saved", not Web search (which the button never fills) told as kept in red.
    toasts.length = 0;
    answer = async () => ({ ok: true, applied: [{ step: 'chat', ok: true }, { step: 'vision', ok: true }, { step: 'image', ok: true }] });
    await ctx.__g.guideApply({ recommended: { apply: { type: 'ai-recommended' } } }, { disabled: false });
    assert.deepStrictEqual(toasts[0], ['Saved. The recommended setting is on.', 'success'], 'a full fill is saved');
    console.log('admin-ai-setup-health: working/failing only from a test with the key it has now, not checked otherwise; the recommended set lists the routed jobs it kept and why, once per tap, naming what AI wrote; the Guide says the same');
})().catch((err) => { console.error(err); process.exit(1); });
