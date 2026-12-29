'use strict';
// The "What signing in adds" rows on the home page each wear their own OpenVibe glyph (live, tools, account, theme,
// history, bell), not the OpenVibe V that the shared icons draw for an unknown name such as "ov:live" (plan new 148).
const assert = require('assert');
const icons = require('openvibe-shared/icons');
const home = require('../server/home/render');

const { html } = home.render();
const section = (html.match(/<section class="sc-sec" id="account"[\s\S]*?<\/section>/) || [''])[0];
assert.ok(section, 'the home page has the account section');
const rows = [...section.matchAll(/<li><a href="[^"]*"><span class="ov-icon" data-icon="([^"]*)" data-ovi="([^"]*)"[^>]*>([\s\S]*?)<\/span><span><b>/g)];
assert.strictEqual(rows.length, 6, 'six rows, each with an icon');
const want = ['live', 'tools', 'account', 'theme', 'history', 'bell'];
const vMark = icons.svg('ov');
rows.forEach(([, name, ovi, svg], i) => {
    assert.strictEqual(name, want[i], `row ${i + 1} names its icon "${want[i]}"`);
    assert.strictEqual(ovi, want[i], `row ${i + 1} resolves to the "${want[i]}" glyph, not the OpenVibe V`);
    assert.notStrictEqual(svg, vMark, `row ${i + 1} draws its own glyph, not the V`);
    assert.match(svg, /^<svg[^>]* width="22" height="22"/, 'the glyph reserves its 22px box');
    assert.strictEqual(svg.replace(' width="22" height="22"', ''), icons.svg(want[i]), `row ${i + 1} is the shared "${want[i]}" glyph`);
});
assert.ok(!/data-ovi="ov"/.test(section), 'no row in the account section falls back to the V');
console.log('home account rows: each draws its own glyph');
