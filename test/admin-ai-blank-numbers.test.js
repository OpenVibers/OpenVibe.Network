'use strict';
// A number left empty on the owner settings form is unset, not an error (public/js/admin/ai.js, 12-08): a blank
// "Top-up fee" (billing.credits) and a blank "How fast results change the order" (ai.exchange) refused every Save of
// their card, so the credits testers list could never be saved. A typed number still has to be one.
//   node test/admin-ai-blank-numbers.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'ai.js'), 'utf8');
const ctx = { esc: (s) => String(s ?? ''), console };
vm.createContext(ctx);
vm.runInContext(src + '\n;globalThis.__pai = { paiReadControl, paiCollect };', ctx);
const { paiReadControl, paiCollect } = ctx.__pai;

const control = (type, value, key) => ({ dataset: { type, key }, value, checked: false });

// One control's reading
assert.deepStrictEqual({ ...paiReadControl(control('integer', '', 'topup_fee_bps'), 'Top-up fee') }, { unset: true }, 'a blank whole number is unset');
assert.deepStrictEqual({ ...paiReadControl(control('number', '  ', 'alpha'), 'How fast') }, { unset: true }, 'a blank number is unset');
assert.deepStrictEqual({ ...paiReadControl(control('integer', '300', 'topup_fee_bps'), 'Top-up fee') }, { value: 300 });
assert.match(paiReadControl(control('integer', '3.5', 'topup_fee_bps'), 'Top-up fee').error, /enter a whole number/, 'a typed number that is not whole still refuses');
assert.match(paiReadControl(control('number', 'abc', 'alpha'), 'How fast').error, /enter a number/);

// A card: the blank number stays out of the save, the testers list goes in
const field = (key, inner) => ({ dataset: { key }, querySelector: (sel) => inner(sel), querySelectorAll: () => [] });
const card = {
    querySelectorAll: () => [
        field('topup_fee_bps', (sel) => (sel === '[data-pai-control]' ? control('integer', '', 'topup_fee_bps') : null)),
        {
            dataset: { key: 'testers' },
            querySelector: (sel) => (sel === '[data-pai-chips]' ? {} : null),
            querySelectorAll: (sel) => (sel === '.pai-chip' ? [{ dataset: { value: JSON.stringify('usr_01KKT9AC60KM7CRTB3WN1Z8P56') } }] : []),
        },
    ],
};
const out = paiCollect(card);
assert.strictEqual(out.error, undefined, `no error: ${out.error}`);
assert.deepStrictEqual(Object.keys(out.values), ['testers'], 'the blank fee is not sent');
assert.deepStrictEqual([...out.values.testers], ['usr_01KKT9AC60KM7CRTB3WN1Z8P56']);
console.log('admin-ai-blank-numbers: a blank number is unset, a typed one is checked, the testers list saves');
