'use strict';
// Setup: a legal to-do marked done with no proof still needs the owner (plan new 332; owner-audit-1208: "record a
// verified checked state for each prerequisite, not assumed fulfillment"). It is counted as it was before the mark,
// in Setup's counts, its group's and the guide's, and it says why; it stays done, so nothing that follows it waits
// again, and it does not wait on another to-do itself. A to-do with its proof counts as done.
//   node test/setup-proof-counts.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { taskRow, settleDependents, checklist, TASKS_SCHEMA } = require('../server/admin/setup');
const rules = require('../public/js/admin/guide-rules.js');

const AT = '2026-12-01T09:30:00Z';
const mark = { done_at: AT, done_by: 'owner' };
const proof = { done_at: AT, evidence: 'ESP id 12345' };
/** Every to-do, with the given ones marked done ({ key: proof | null }). */
const listOf = (marked) => {
    const rows = Object.entries(TASKS_SCHEMA.properties).map(([k, p]) => (k in marked ? taskRow(k, p, mark, marked[k]) : taskRow(k, p, null)));
    return checklist(settleDependents(rows));
};
const by = (list, key) => list.rows.find((r) => r.key === key);
const legal = (list) => list.groups.find((g) => g.id === 'legal').counts;

const none = listOf({});
assert.deepStrictEqual([none.counts.needed, none.counts.actions], [3, 2], 'NCMEC, CSAM (after NCMEC) and DMCA wait; PSL, DNSSEC and the top-up are optional');

// ── Done with no proof: still needs the owner, in every count ──
let list = listOf({ dmca_agent: null });
let r = by(list, 'dmca_agent');
assert.deepStrictEqual([r.state, r.done.at, r.done.proof_missing], ['needed', '2026-12-01', true]);
assert.deepStrictEqual(list.counts, none.counts, 'a click alone takes nothing off what needs the owner');
assert.deepStrictEqual(legal(list), legal(none));
// With its proof it is done.
list = listOf({ dmca_agent: proof });
assert.strictEqual(by(list, 'dmca_agent').state, 'connected');
assert.deepStrictEqual([list.counts.needed, list.counts.actions, list.counts.connected], [2, 1, 1]);
// Nothing waits on the Public Suffix List: marked without proof it is Optional again, never Connected.
list = listOf({ public_suffix_list: null });
assert.strictEqual(by(list, 'public_suffix_list').state, 'optional');
assert.deepStrictEqual(list.counts, none.counts);

// ── A done mark neither waits nor makes another wait ──
// NCMEC marked without proof: it needs its proof, and CSAM scanning (done with the email NCMEC gave) is its own action.
list = listOf({ ncmec_registration: null });
assert.strictEqual(by(list, 'ncmec_registration').state, 'needed');
assert.strictEqual(by(list, 'csam_scanning').after, undefined, 'CSAM scanning does not wait on a registration that was done');
assert.strictEqual(by(list, 'ncmec_registration').unblocks, undefined);
assert.deepStrictEqual([list.counts.needed, list.counts.actions], [3, 3]);
// CSAM scanning marked without proof, NCMEC not done: CSAM is its own action (add the proof), not "Waits".
list = listOf({ csam_scanning: null });
assert.strictEqual(by(list, 'csam_scanning').after, undefined);
assert.deepStrictEqual([list.counts.needed, list.counts.actions], [3, 3]);
// Both done with proof: nothing legal needs the owner.
list = listOf({ ncmec_registration: proof, csam_scanning: proof, dmca_agent: proof });
assert.deepStrictEqual([legal(list).needed, legal(list).actions], [0, 0]);

// ── The guide counts it and says what it wants ──
const guide = (l) => {
    const out = rules.build({ setup: l, ai: null, machines: [], progress: { skipped: [], seen: ['welcome'] } });
    return out.steps.find((s) => s.id === 'keys-legal');
};
let step = guide(listOf({ ncmec_registration: proof, csam_scanning: proof, dmca_agent: null }));
assert.deepStrictEqual([step.state, step.count], ['needs_you', 1], 'the guide still asks the owner');
assert.strictEqual(step.plain, '1 marked done needs its proof: add a link or a short note that shows it.');
assert.ok(step.rows.indexOf('network/network.setup/dmca_agent') < step.rows.indexOf('network/network.setup/ncmec_registration'), 'drawn with what waits');
step = guide(listOf({ dmca_agent: null, csam_scanning: null }));
assert.strictEqual(step.count, 3);
assert.match(step.plain, /^1 thing here waits on you\. .* 2 marked done need their proof: add a link or a short note that shows it\.$/);
step = guide(listOf({ ncmec_registration: proof, csam_scanning: proof, dmca_agent: proof }));
assert.notStrictEqual(step.state, 'needs_you');

// ── The page: the summary counts it; the row says No proof, with the "where to get it" folded as for a done to-do ──
const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const ctx = {
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    timeAgo: () => '5m ago', currentUser: null, console, URL, document: { addEventListener() {} }, location: { hash: '' },
};
vm.createContext(ctx);
vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__s = { setupSummary, setupRowHtml, glossaryEntry };', ctx);
const S = ctx.__s;
list = listOf({ ncmec_registration: proof, csam_scanning: proof, dmca_agent: null });
assert.match(S.setupSummary(list.counts), /^1 thing needs you · 0 not working · 2 connected · 3 optional$/);
const html = S.setupRowHtml(by(list, 'dmca_agent'));
assert.ok(html.includes('>No proof<') && html.includes('No proof yet: add a link or a note.'), html);
assert.ok(html.indexOf('setup-where') > html.indexOf('<details class="setup-more">'), 'it was done: the sign-up link folds under More, as for any done to-do');
assert.match(S.glossaryEntry('setup-states').text, /No proof marks a legal to-do marked done without a link or a note/);

process.stdout.write('setup-proof-counts: ok\n');
