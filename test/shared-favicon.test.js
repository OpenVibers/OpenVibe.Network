'use strict';
// Network's /shared serves what Shared serves by itself too (plan 7.9, 12-09): the tab icon every head names
// (/shared/favicon/<site>.svg, Shared 4.379.0) and /shared/favicon.ico. openvibe.link's head named
// /shared/favicon/network.svg and Network answered 404, because its own /shared served browser files and share cards only.
const assert = require('assert');
const appIcon = require('openvibe-shared/app-icon');
const { bootServer } = require('./helpers/boot-server');

(async () => {
    const srv = await bootServer();
    try {
        const get = (p, headers = {}) => fetch(srv.base + p, { headers, signal: AbortSignal.timeout(10000) }).then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), body: await r.text() }));
        const named = appIcon.faviconUrl('network');
        const icon = await get(named);
        assert.strictEqual(icon.status, 200, `${named} answers`);
        assert.match(icon.type, /^image\/svg\+xml/);
        assert.strictEqual(icon.body, appIcon.favicon({ site: 'network' }));
        assert.match(icon.cache, /immutable/, 'kept for good at its hash');
        const ico = await get('/shared/favicon.ico', { host: 'openvibe.link' });
        assert.strictEqual(ico.status, 200);
        assert.match(ico.type, /^image\/svg\+xml/);
        const nav = await get('/shared/navbar.js');
        assert.strictEqual(nav.status, 200, 'its own browser files still answer as before');
        assert.strictEqual((await get('/shared/serve.js')).status, 404, 'never a server module');
        console.log("shared-favicon: Network's /shared answers the tab icons Shared names, and still never a server module");
    } finally { await srv.stop(); }
})().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });   // the boot leaves handles open
