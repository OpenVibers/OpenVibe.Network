'use strict';
// GET /api/v1/settings/public (12-17): only the public settings, and OpenVibe.Help's alias cleaned to one safe segment.
const assert = require('assert');
const express = require('express');
const { createPublicSettings, KEYS } = require('../server/settings/public');

async function serve(values) {
    const app = express();
    app.use(createPublicSettings({ db: { getSetting: async (k) => (k in values ? values[k] : null) } }));
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/settings/public`);
    const body = await r.json();
    server.close();
    return { r, body };
}

(async () => {
    const a = await serve({ platform_name: 'OpenVibe', help_answers_alias: '/My-Link', resend_api_key: 're_secret' });
    assert.strictEqual(a.r.status, 200);
    assert.match(a.r.headers.get('cache-control') || '', /max-age=60/);
    assert.deepStrictEqual(Object.keys(a.body.settings).sort(), [...KEYS].sort(), 'only the public keys');
    assert.strictEqual(a.body.settings.help_answers_alias, 'my-link', 'the alias is one lowercase segment without a slash');
    assert.ok(!JSON.stringify(a.body).includes('re_secret'), 'no other setting leaks');
    const b = await serve({ help_answers_alias: '../admin?x=1' });
    assert.strictEqual(b.body.settings.help_answers_alias, '', 'an unsafe alias is dropped');
    const c = await serve({});
    assert.strictEqual(c.body.settings.help_answers_alias, '', 'no alias set');
    console.log('settings-public: only public keys, alias cleaned, unsafe alias dropped');
})().catch((e) => { console.error(e); process.exit(1); });
