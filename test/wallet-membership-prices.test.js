'use strict';
/**
 * The Membership sheet's prices as a person reads them: whole dollars and whole Vibes stand without .00, everything else
 * keeps its cents. (Plus became $5 a month on 2026-12-22; someone who joined at $4.99 still sees $4.99.)
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'wallet', 'membership.js'), 'utf8');

async function prices(plans) {
    const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
    window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    window.OVWallet = { api: async () => ({ membership: null, credit_bits: 0, plans }) };
    vm.runInNewContext(source, { window, document, Intl, Date, Math, Number, String });
    window.OVWalletMembership.open();
    for (let i = 0; i < 20 && !document.querySelector('.w-plan'); i++) await new Promise((r) => setImmediate(r));
    return [...document.querySelectorAll('.w-plan')].map((c) => `${c.querySelector('h3').textContent}: ${c.querySelector('.w-plan-price').textContent}`);
}

(async () => {
    assert.deepEqual(await prices([{ plan: 'plus', price_cents: 500, vibes: 5 }, { plan: 'pro', price_cents: 1000, vibes: 10 }]),
        ['Plus: $5 a month · 5 Vibes', 'Pro: $10 a month · 10 Vibes']);
    assert.deepEqual(await prices([{ plan: 'plus', price_cents: 499, vibes: 4.99 }, { plan: 'pro', price_cents: 550, vibes: 5.5 }]),
        ['Plus: $4.99 a month · 4.99 Vibes', 'Pro: $5.50 a month · 5.50 Vibes']);
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'wallet.html'), 'utf8');
    assert.match(page, /Plus \$5 or Pro \$10 a month/, 'the wallet page names the same prices');
    console.log('wallet-membership-prices: whole prices without .00, others keep their cents');
})().catch((e) => { console.error(e); process.exit(1); });
