'use strict';
// A Save sends only what changed (public/js/admin/ai.js paiChanged; 12-09, Codex: saving only "List every model by
// name" also sent the untouched Charge Credits switches, which asked for a money confirmation and the owner's
// step-up). A setting never saved shows its default: an unticked box, an empty nullable, an empty text, the schema's
// default. None of those is a change; a real change is.
//   node test/admin-ai-save-changes.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'ai.js'), 'utf8');
const ctx = { esc: (s) => String(s ?? ''), console };
vm.createContext(ctx);
vm.runInContext(src + '\n;globalThis.__pai = { paiChanged };', ctx);
const { paiChanged } = ctx.__pai;

const props = {
    model_catalog: { type: 'boolean', title: 'List every model by name' },
    credits: { type: 'boolean', 'x-danger': true, title: 'Charge Credits' },
    credits_testers: { type: 'array', 'x-danger': true },
    max_cost_usd: { type: ['number', 'null'] },
    note: { type: 'string' },
    strategy: { type: 'string', default: 'balanced' },
};
// The owner turns the catalog on; nothing else was ever saved.
const shown = { model_catalog: true, credits: false, credits_testers: [], max_cost_usd: null, note: '', strategy: 'balanced' };
const out = JSON.parse(JSON.stringify(paiChanged(shown, {}, props)));
assert.deepStrictEqual(out, { model_catalog: true }, 'only the switch that changed');

// A real change to a danger setting is still a change (and so still confirmed).
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ ...shown, credits: true }, {}, props))), { model_catalog: true, credits: true });
// Saved values compare as before: turning a saved switch off is a change.
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ credits: false }, { credits: true }, props))), { credits: false });
// A default that differs from the schema's is a change.
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ strategy: 'cheapest' }, {}, props))), { strategy: 'cheapest' });
// An object form keeps the members it did not draw.
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ limits: { a: 2 } }, { limits: { a: 1, b: 3 } }, {}))), { limits: { a: 2, b: 3 } });
// 12-09, Codex: the GPU card drew a never-set money allowance as 0; saving only the margin asked to confirm "$0".
// What the card showed when drawn, still showing, is not a change; the margin is; a real edit of the allowance is.
const gpuProps = { extra_hourly_nano: { type: 'integer', 'x-danger': true }, markup_percent: { type: 'integer' } };
const drawn = { extra_hourly_nano: 0, markup_percent: 0 };
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ extra_hourly_nano: 0, markup_percent: 5 }, {}, gpuProps, drawn))), { markup_percent: 5 }, 'only the margin');
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ extra_hourly_nano: 2000000, markup_percent: 5 }, {}, gpuProps, drawn))), { extra_hourly_nano: 2000000, markup_percent: 5 }, 'an edited allowance is a change');
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ extra_hourly_nano: 0 }, { extra_hourly_nano: 7 }, gpuProps, drawn))), { extra_hourly_nano: 0 }, 'a saved value compares with what was saved');
assert.deepStrictEqual(JSON.parse(JSON.stringify(paiChanged({ extra_hourly_nano: 0, markup_percent: 5 }, {}, gpuProps))), { extra_hourly_nano: 0, markup_percent: 5 }, 'without a snapshot, as before');
console.log('admin-ai-save-changes: an untouched default is not a change; a real change is');
