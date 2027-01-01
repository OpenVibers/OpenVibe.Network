'use strict';
// The home page's "For developers and crawlers" cards each draw an OpenVibe glyph on the server. "Source on GitHub" named
// Font Awesome's fa-code-branch, and no icon font loads on this page, so its tile was empty (plan new 148).
const assert = require('assert');
const glyphs = require('openvibe-shared/glyphs');
const home = require('../server/home/render');

const { html } = home.render();
const section = (html.match(/<section class="sc-sec home-dev" id="developers"[\s\S]*?<\/section>/) || [''])[0];
assert.ok(section, 'the home page has the developers section');
assert.ok(!/\bfa-[a-z]/.test(section), 'no card in the developers section names a Font Awesome icon');
assert.ok(!/<i\b/.test(section), 'no card leaves an empty <i> for an icon font to fill');

const cards = [...section.matchAll(/<a class="sc-card" href="([^"]*)"><span class="sc-ic[^"]*">([\s\S]*?)<\/span><span><b>([^<]*)<\/b>/g)];
assert.strictEqual(cards.length, 4, 'four developer cards');
for (const [, href, ic, title] of cards) {
    assert.match(ic, /^<span class="ov-icon[^"]*" data-icon="[a-z-]+"[^>]*aria-hidden="true"><svg\b[\s\S]*<\/svg><\/span>$/, `"${title}" (${href}) draws an inline SVG glyph`);
}
const github = cards.find(([, href]) => href === 'https://github.com/OpenVibers');
assert.ok(github, 'the source card links to the OpenVibers organization');
assert.strictEqual(github[3], 'Source on GitHub');
assert.match(github[2], /data-icon="branch"/, 'the source card names the Design "branch" glyph');
assert.ok(github[2].includes(glyphs.svg('branch')), 'the source card draws the shared "branch" glyph');
console.log('home developers cards: each draws an OpenVibe glyph, none a Font Awesome name');
