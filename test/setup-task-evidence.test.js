'use strict';
// Setup: a legal to-do records its proof (plan new 332; owner-audit-1208: "record a verified checked state for each
// prerequisite, not assumed fulfillment"). NCMEC, CSAM scanning, the DMCA agent and the Public Suffix List carry who
// checked it, when, and a link or a note; one marked done before proof was asked for says so instead of plain Done; the
// page asks for the proof before Mark done and shows it once given, escaped, and links only an https address.
//   node test/setup-task-evidence.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const config = require('openvibe-shared/config');
const { taskRow, TASKS_SCHEMA, PROOF_SCHEMA } = require('../server/admin/setup');

const P = TASKS_SCHEMA.properties;
const row = (key, value, proof) => taskRow(key, P[key], value, proof);
const given = (evidence) => ({ done_at: AT, evidence });
const AT = '2026-12-22T09:30:00Z';

// ── Which to-dos need proof: the legal ones, and only those ──
const proof = Object.keys(P).filter((k) => row(k, null).proof_needed).sort();
assert.deepStrictEqual(proof, ['csam_scanning', 'dmca_agent', 'ncmec_registration', 'public_suffix_list']);
assert.strictEqual(row('dnssec_records', null).proof_needed, false);
assert.strictEqual(row('provider_topup', null).proof_needed, false);

// ── The proof has a namespace of its own, and it reads clearly ──
assert.strictEqual(PROOF_SCHEMA.properties.dmca_agent.properties.evidence.type, 'string');
assert.deepStrictEqual(Object.keys(PROOF_SCHEMA.properties).sort(), proof, 'a proof for each legal to-do, and only those');
// network.setup keeps the done mark exactly as the previous release validates it (additionalProperties: false), so a
// rollback can still mark to-dos done after a proof was given.
for (const k of Object.keys(P)) assert.deepStrictEqual(Object.keys(P[k].properties).sort(), ['done_at', 'done_by'], k);
if (typeof config.lintSchema === 'function') {
    assert.deepStrictEqual(config.lintSchema(TASKS_SCHEMA), []);
    assert.deepStrictEqual(config.lintSchema(PROOF_SCHEMA), [], 'the proof field has a title and a clear description');
}

// ── A link is a link (https only); anything else is a note ──
let r = row('dmca_agent', { done_at: AT, done_by: 'owner' }, given('https://dmca.copyright.gov/osp/publish/history.html?search=OpenVibe'));
assert.deepStrictEqual(r.done, { at: '2026-12-22', by: 'owner', evidence: { link: 'https://dmca.copyright.gov/osp/publish/history.html?search=OpenVibe', note: null } });
assert.strictEqual(r.state, 'connected');
r = row('public_suffix_list', { done_at: AT, done_by: 'owner' }, given('javascript:alert(1)'));
assert.deepStrictEqual(r.done.evidence, { link: null, note: 'javascript:alert(1)' }, 'never a link that is not https');
r = row('ncmec_registration', { done_at: AT, done_by: 'owner' }, given('  ESP id  \n 12345  '));
assert.deepStrictEqual(r.done.evidence, { link: null, note: 'ESP id 12345' });

// ── Done before proof was asked for: still done and flagged, but counted Needed until the proof is added ──
r = row('ncmec_registration', { done_at: AT, done_by: 'owner' });
assert.strictEqual(r.state, 'needed');
assert.strictEqual(r.done.proof_missing, true);
// A proof counts only for the mark it was given with: one marked done again (by the previous release after a
// rollback, say) without proof has none, and a proof whose mark never landed shows nothing.
r = row('ncmec_registration', { done_at: '2026-12-23T08:00:00Z', done_by: 'owner' }, given('ESP id 12345'));
assert.deepStrictEqual([r.state, r.done.evidence, r.done.proof_missing], ['needed', null, true]);
assert.strictEqual(row('ncmec_registration', null, given('ESP id 12345')).done, null);
assert.strictEqual(row('dnssec_records', { done_at: AT, done_by: 'owner' }).done.proof_missing, undefined, 'a to-do outside the legal group needs none');

// ── The page ──
const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const ctx = {
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    timeAgo: () => '5m ago', currentUser: null, console, URL, document: { addEventListener() {} }, location: { hash: '' },
};
vm.createContext(ctx);
vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__s = { setupStateLine, setupRowHtml, setupTask };', ctx);
const S = ctx.__s;

const missing = row('ncmec_registration', { done_at: AT, done_by: 'owner' });
assert.strictEqual(S.setupStateLine(missing), 'Done on 2026-12-22 by @owner. No proof yet: add a link or a note.');
let html = S.setupRowHtml(missing);
assert.ok(html.includes('>No proof<') && html.includes('setup-state is-warn') && !html.includes('>Done<'), 'a click alone is not drawn as Done');

const linked = row('dmca_agent', { done_at: AT, done_by: 'owner' }, given('https://www.dmca.copyright.gov/osp/x?a=1&b="2"'));
assert.strictEqual(S.setupStateLine(linked), 'Done on 2026-12-22 by @owner.');
html = S.setupRowHtml(linked);
assert.ok(html.includes('>Done<'));
assert.ok(html.includes('<p class="setup-proof">Proof: <a href="https://www.dmca.copyright.gov/osp/x?a=1&amp;b=%222%22" target="_blank" rel="noopener noreferrer">dmca.copyright.gov '), html);

html = S.setupRowHtml(row('public_suffix_list', { done_at: AT, done_by: 'owner' }, given('<img src=x onerror=alert(1)> PR #2401 merged')));
assert.ok(html.includes('Proof: &lt;img src=x onerror=alert(1)&gt; PR #2401 merged</p>'), 'a note is escaped');
assert.ok(!html.includes('<img') && !/href="javascript/.test(S.setupRowHtml(row('public_suffix_list', { done_at: AT, done_by: 'o' }, given('javascript:alert(1)')))));

// Mark done with no proof never reaches the server.
(async () => {
    const said = [];
    ctx.api = async () => { throw new Error('the server must not be called'); };
    ctx.setupShowResult = (li, text, tone) => said.push([text, tone]);
    const button = { disabled: false };
    await S.setupTask({}, row('csam_scanning', null), button, true, '');
    assert.deepStrictEqual(said, [['Add the proof first: a link or a short note.', 'bad']]);
    assert.strictEqual(button.disabled, false);
    // and with proof it sends it
    let sent = null;
    ctx.api = async (url, opts) => { sent = { url, body: opts.body }; return { ok: true }; };
    ctx.toast = () => {};
    ctx.loadSetup = async () => {};
    await S.setupTask({}, row('csam_scanning', null), button, true, 'Turned on in Cloudflare, Caching > Configuration');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(sent)), { url: '/api/admin/setup/tasks/csam_scanning', body: { done: true, evidence: 'Turned on in Cloudflare, Caching > Configuration' } });
    process.stdout.write('setup-task-evidence: ok\n');
})().catch((err) => { console.error(err); process.exit(1); });
