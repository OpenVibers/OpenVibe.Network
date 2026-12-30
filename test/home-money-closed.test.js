'use strict';
const assert = require('assert');
const home = require('../server/home/render');
const { createPaymentsStatus } = require('../server/home/payments');

const closed = home.render({ paymentsOpen: false }).html;
for (const id of ['tips', 'vip']) assert.ok(!closed.includes(`data-id="${id}"`), `${id} invitation is hidden`);
assert.ok(closed.includes('data-id="live"'), 'ordinary intents remain');

const open = home.render({ paymentsOpen: true }).html;
for (const id of ['tips', 'vip']) assert.ok(open.includes(`data-id="${id}"`), `${id} invitation returns when Billing opens`);
assert.ok(open.includes('Get tips on stream') && open.includes('Start a membership'));

(async () => {
    for (const answer of [true, false, null]) {
        const paymentsOpen = createPaymentsStatus({
            billingUrl: 'https://billing.example',
            fetchImpl: async (url) => {
                assert.strictEqual(url, 'https://billing.example/api/v1/rates');
                if (answer === null) throw new Error('Billing unavailable');
                return { ok: true, json: async () => ({ payments: { open: answer } }) };
            },
        });
        assert.strictEqual(await paymentsOpen(), answer === true, 'only Billing open:true allows invitations');
    }
    console.log('home-money-closed: both payment states and no answer pass');
})().catch((err) => { console.error(err); process.exitCode = 1; });
