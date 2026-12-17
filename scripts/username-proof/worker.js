'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const [name, repo] = process.argv.slice(2);

async function execute() {
    // Never import a server until the environment is isolated. No URLs, credentials,
    // deployment flags, user home, or database choices are inherited by this worker.
    assert.equal(process.env.NODE_ENV, 'test');
    assert.equal(process.env.OV_TEST_STORE, 'pglite');
    assert.equal(process.env.NETWORK_TEST_STORE, 'pglite');
    assert.equal(process.cwd(), process.env.HOME);
    assert.equal(process.env.TMPDIR, process.env.HOME);
    assert.ok(!Object.keys(process.env).some(k => k.endsWith('_URL') || k.startsWith('PG')));
    require('../../test/helpers/no-egress');
    const load = createRequire(path.join(repo, 'package.json'));
    const trace = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (['Network', 'Chat', 'Live'].includes(name)) {
        await import(pathToFileURL(load.resolve('./test/helpers/pg-preload.mjs')).href);
    }
    if (name === 'Network') return require('./network')(load);
    const probe = { Chat: require('./chat'), Live: require('./live'), ...require('./access'), ...require('./commerce') }[name];
    return probe(load, trace);
}

execute().then(trace => {
    fs.writeSync(3, JSON.stringify({ complete: name, trace }));
    process.exit(0);
}, e => {
    const at = String(e.stack || '').match(/username-proof[/\\]([\w-]+\.js:\d+:\d+)/)?.[1];
    fs.writeSync(3, JSON.stringify({ error: (e instanceof assert.AssertionError ? 'assertion' : 'fixture error') + (at ? ' ' + at : '') }));
    process.exit(1);
});
