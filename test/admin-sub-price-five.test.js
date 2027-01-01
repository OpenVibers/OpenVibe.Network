'use strict';
// The admin panel's words for Live's sub_price_usd fallback follow Live's own default: $5 (the owner, 12-22;
// OpenVibe.Live migration 0076 and its `_num('sub_price_usd', 5)` fallbacks). The panel said US $4.99 after
// Live had moved on, so an owner restoring "the default" would have typed the old price back in.
//   node test/admin-sub-price-five.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'settings.js'), 'utf8');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ctx = { esc, console };
vm.createContext(ctx);
vm.runInContext(src + '\n;globalThis.__s = { adminSettingLabel, ADMIN_LIVE_DEFAULTS };', ctx);
const { adminSettingLabel, ADMIN_LIVE_DEFAULTS } = ctx.__s;

// What the Payments tab shows beside the field (public/js/admin/payments.js calls adminSettingLabel(s.key, s)).
const label = adminSettingLabel('sub_price_usd', { key: 'sub_price_usd', type: 'number', description: 'Monthly channel subscription price in USD' });
assert.match(label, /Subscription price \(US dollars\)/);
assert.match(label, /fallback subscription price is US \$5 when Billing supplies no price/, label);
assert.doesNotMatch(label, /4\.99/, 'the old price is gone from the label');

// The published starting value beside it says the same.
assert.strictEqual(ADMIN_LIVE_DEFAULTS.sub_price_usd, '5');

// Nothing else in the admin settings words still names the old price.
assert.doesNotMatch(src, /4\.99/, 'no $4.99 left in public/js/admin/settings.js');

console.log('admin-sub-price-five: ok');
