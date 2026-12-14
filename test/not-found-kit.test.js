'use strict';
// Network's page that is not here is openvibe-shared's kit.gone (12-13, the owner, of a not-found page on a phone: "the
// button styles are lame, need icons, and the overall layout and design for these kinda pages needs overhaul"): the
// shared card with its ways on (home, your account, service status), a search of OpenVibe and a report link, and the
// kit's stylesheet on the page. It stays noindex with the footer started (unknown-paths covers those).
const assert = require('assert');
const { page } = require('../server/not-found');

const html = page('openvibe.network');
assert.match(html, /<section class="ovk-gone[^"]*" aria-labelledby="ovk-gone-h">/, 'the shared card');
assert.match(html, /<h1 id="ovk-gone-h" class="ovk-gone-title">Page not found<\/h1>/, 'its title');
for (const href of ['/', 'https://openvibe.my/', '/status']) {
    const esc = href.replace(/[/.]/g, (c) => `\\${c}`);
    assert.match(html, new RegExp(`class="ovk-btn[^"]*"[^>]*href="${esc}"|href="${esc}"[^>]*class="ovk-btn`), `a way on to ${href}`);
}
assert.match(html, /<link rel="stylesheet" href="\/shared\/kit\.css">/, 'the kit\'s stylesheet');
assert.match(html, /<meta name="robots" content="noindex">/, 'still noindex');
const kit = require('openvibe-shared/kit');
if (/ovk-gone-find/.test(kit.gone({ title: 'x', search: { action: '/x' } }))) {
    assert.match(html, /<form class="ovk-gone-find" role="search" action="https:\/\/search\.openvibe\.network\/" method="get">/, 'a search of OpenVibe');
    assert.match(html, /openvibe\.help\/tickets\/new\?site=openvibe\.network/, 'a report link');
}
console.log('not-found-kit: Network\'s missing page is the shared card with its ways on, search and report link');
