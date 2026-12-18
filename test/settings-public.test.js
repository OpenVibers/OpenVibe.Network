'use strict';
// Exercise the production router on loopback with an isolated settings store.
const assert = require('assert/strict');
const express = require('express');
const { createPublicSettings } = require('../server/settings/public');

const names = ['platform_name', 'registration_open', 'default_theme', 'help_answers_alias'];
const row = (key, value, type = 'string') => ({ key, value, type });

async function serve(rows, { isPublic = () => true, beforeRead, failRead = false } = {}) {
    let queried = [];
    const db = {
        getSetting() { throw new Error('the public reader must never use the general getter'); },
        prepare(sql) {
            assert.match(sql, /^SELECT key, value, type FROM site_settings WHERE key IN /);
            assert.match(sql, /AND type <> 'secret'$/);
            return { async all(...keys) {
                queried = keys;
                if (failRead) throw new Error('fixture read unavailable');
                beforeRead?.();
                return rows.filter(({ key, type }) => keys.includes(key) && type !== 'secret');
            } };
        },
    };
    const app = express();
    app.use(createPublicSettings({ db, isPublic }));
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    try {
        const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/settings/public');
        return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json(), queried };
    } finally {
        await new Promise((ok) => server.close(ok));
    }
}

(async () => {
    const a = await serve([row('platform_name', 'OpenVibe'), row('registration_open', 'false', 'boolean'),
        row('default_theme', 'vibe'), row('help_answers_alias', ' /My-Link '), row('internal_label', 'internal fixture')]);
    assert.strictEqual(a.status, 200);
    assert.strictEqual(a.cache, 'public, max-age=60');
    assert.deepStrictEqual(a.queried, names, 'query only four literal public keys');
    assert.deepStrictEqual(a.body, { settings: { platform_name: 'OpenVibe', registration_open: false, default_theme: 'vibe', help_answers_alias: 'my-link' } });

    const b = await serve([row('platform_name', 'hidden fixture', 'secret'), row('default_theme', 'withheld fixture')],
        { isPublic: (key) => key !== 'default_theme' });
    assert.ok(!b.queried.includes('default_theme'), 'a key withheld by the classifier is not even queried');
    assert.deepStrictEqual(b.body.settings, { platform_name: null, registration_open: null, default_theme: null, help_answers_alias: '' });

    let available = true;
    const duringRead = await serve([row('platform_name', 'withheld fixture')],
        { isPublic: (key) => key !== 'platform_name' || available, beforeRead: () => { available = false; } });
    assert.strictEqual(duringRead.body.settings.platform_name, null, 'classification is rechecked before replying');

    for (const value of ['../admin?x=1', '//two', 'docs', 'internal', 'contact']) {
        assert.strictEqual((await serve([row('help_answers_alias', value)])).body.settings.help_answers_alias, '', 'bad or reserved alias is absent');
    }
    assert.strictEqual((await serve([])).body.settings.help_answers_alias, '', 'an absent row is a valid empty setting');
    const failure = await serve([], { failRead: true });
    assert.strictEqual(failure.status, 503);
    assert.strictEqual(failure.cache, 'no-store');
    assert.deepStrictEqual(failure.body, { error: 'Public settings are temporarily unavailable.' });
    const missingClassifier = await serve([], { isPublic: () => { throw new Error('classification unavailable'); } });
    assert.strictEqual(missingClassifier.status, 503);
    assert.strictEqual(missingClassifier.cache, 'no-store');
    console.log('settings-public: explicit keys, classification, real HTTP fallback and alias policy passed');
})().catch((e) => { console.error(e); process.exit(1); });
