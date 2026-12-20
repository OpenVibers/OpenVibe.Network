'use strict';
// M4-1220-A Network polish (ov-gui-polish standard): profile badges are 44 px touch targets and no
// profile/home label text sits under 12 px. Measured on the live page 12-20: .pf-badge 34 px tall,
// .pf-stat-k/.pf-kind 11.5 px, .pf-rarity/.pf-place-pic b 10.9 px, .now-n 11.5 px.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const profile = fs.readFileSync(path.join(__dirname, '..', 'server', 'profile', 'public.js'), 'utf8');
const home = fs.readFileSync(path.join(__dirname, '..', 'server', 'home', 'render.js'), 'utf8');

function rule(src, sel) {
    const m = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`).exec(src);
    assert.ok(m, `${sel} rule exists`);
    return m[1];
}

assert.match(rule(profile, '.pf-badge'), /min-height:\s*44px/, 'badge links are 44 px touch targets');
assert.match(rule(profile, '.pf-stat-k'), /font-size:\s*\.75rem/, 'stat labels at least 12 px');
assert.match(rule(profile, '.pf-kind'), /font-size:\s*\.75rem/, 'kind labels at least 12 px');
assert.match(rule(profile, '.pf-rarity'), /font-size:\s*\.75rem/, 'rarity labels at least 12 px');
assert.match(rule(profile, '.pf-worn-tag'), /font-size:\s*\.75rem/, 'worn tags at least 12 px');
assert.match(rule(profile, '.pf-place-pic b'), /font-size:\s*\.75rem/, 'duration badges at least 12 px');
assert.match(rule(home, '.now-n'), /font:\s*700 12px\/1/, 'now counts at least 12 px');

console.log('profile-polish-targets: badges 44 px, no label text under 12 px on profile/home');
