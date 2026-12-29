'use strict';
// Link's host has its own static map, not Network's home map. Use the pinned Shared directory as the
// independent source of expected public sites; do not boot a service or fetch any of the links.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { llmsTxt, SITE } = require('../server/link/routes');
const page = require('../server/link/page');

const catalog = JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/seo')), 'crawl-sites.json'), 'utf8'));
const text = llmsTxt();
const title = '## The rest of OpenVibe';
const count = (s, fragment) => s.split(fragment).length - 1;
assert.equal(count(text, title), 1, 'one network directory');
assert.equal(count(text, '## For AI agents'), 1, 'one agent section');
assert.equal(count(text, '## What an agent can do here'), 1, 'one local agent account');
const tail = text.split(title)[1];
const entries = [...tail.matchAll(/^.*\. Map: (https:\/\/\S+)$/gm)].map((m) => m[1]);
const expected = catalog.sites.filter((s) => s.id !== 'link').map((s) => new URL('/llms.txt', s.url).href);
assert.deepEqual(entries.slice().sort(), expected.slice().sort(), 'each other public site appears exactly once');
assert.ok(!entries.includes(`${SITE}/llms.txt`), 'the directory does not list Link itself');
assert.ok(entries.includes('https://openvibe.bot/llms.txt'), 'Bot remains a separate site');

// The existing local material and its literal fenced block stay above the Shared directory.
const own = text.split('## For AI agents')[0];
assert.ok(own.startsWith('# OpenVibe Link\n\n> OpenVibe Link is one program'));
assert.ok(own.indexOf('## The page') < own.indexOf('## Install'));
assert.ok(own.indexOf('## Install') < own.indexOf('## The docs'));
for (const href of [`${SITE}/`, `${SITE}/install`, `${SITE}/machines`, `${SITE}/jobs`, `${SITE}/automations`,
    ...['install', 'computer', 'worker', 'protocol', 'memory'].map((n) => `${page.DOCS}/${n}.md`), 'https://github.com/OpenVibers/OpenVibe.Link']) {
    assert.ok(own.includes(`(${href})`), `kept local link: ${href}`);
}
assert.equal(count(own, `\`\`\`sh\n${page.INSTALL_LINE}\n\`\`\``), 1, 'kept the existing fenced setup line verbatim');
console.log(`link-llms-directory: ${entries.length} other public site maps, existing local text preserved`);
