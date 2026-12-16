'use strict';
// 12-16, the owner: "users are still missing their hats/equips/name effects and other shit they have setup in their
// network inventory account … that needs to applies to user's names everywhere across all sites": names carry their
// valid subject first, else their username, and nothing for AI, relayed, system, anonymous or invalid people.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { nameAttr, subjectOf, usernameOf } = require('../server/identity/name-mark');

const S = 'usr_01JZ0000000000000000000AAA';
assert.strictEqual(nameAttr({ subject: S, username: 'ana' }), ` data-ov-subject="${S}"`);
assert.strictEqual(nameAttr({ subject_id: S, username: 'ana' }), ` data-ov-subject="${S}"`, 'a signed-in user carries subject_id');
assert.strictEqual(nameAttr({ username: 'ana' }), ' data-ov-user="ana"');
assert.strictEqual(nameAttr({ subject: 'not-a-subject', username: 'ana' }), ' data-ov-user="ana"', 'invalid subject falls back to username');
assert.strictEqual(nameAttr({ username: 'not a user' }), '', 'invalid username is not marked');
assert.strictEqual(nameAttr({}), '');
assert.strictEqual(subjectOf({ subject: S, is_anon: true }), S, 'anonymous has no valid subject anyway');
for (const p of [{ subject: S, username: 'ana', is_ai: true }, { subject: S, username: 'ana', origin: 'ai' }, { subject: S, username: 'ana', is_relay: true }, { subject: S, username: 'ana', is_system: true }, { username: 'ana', is_anon: true }]) {
    assert.strictEqual(nameAttr(p), '', JSON.stringify(p));
}
assert.strictEqual(usernameOf({ username: 'ana' }), 'ana');

// The server pages and client pages carry the marks on the elements that hold the names.
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
assert.match(read('server/profile/public.js'), /fxClass \? `<span class="ov-fx \$\{fxClass\}" title="\$\{esc\(fx\.name\)\}"\$\{mark\}>/, 'the profile name wears the mark');
assert.match(read('server/home/render.js'), /data-ov-user="\$\{esc\(whoUser\)\}"/, 'the home cards mark the channel name');
assert.match(read('server/sharing/page.js'), /subHtml: 'shared by ' \+ markedLabel\(i\.owner\)/, 'the shared page marks the owner');
assert.match(read('public/js/login.js'), /<span class="name"\$\{acctMark\}>/, 'the account chooser marks the name');
assert.match(read('public/js/my/profile.js'), /markName\(nameEl, user\)/, 'the account header marks the name');
console.log('name-mark passed');
