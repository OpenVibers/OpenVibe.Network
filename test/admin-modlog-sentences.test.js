'use strict';
// The Moderation log reads as sentences with names (plan §K.2; 11-29: it showed usr_… ids for who acted and on whom).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'moderation.js'), 'utf8');
const from = src.indexOf('function modlogSentence');
const to = src.indexOf('async function loadModLog');
assert.ok(from > 0 && to > from);
const ctx = {};
vm.createContext(ctx);
vm.runInContext(src.slice(from, to) + '\nthis.say = modlogSentence;', ctx);
assert.strictEqual(ctx.say({ actor_name: 'alex', action: 'site_ban', target_name: 'spammer', service: 'live', reason: 'spam' }), 'alex site ban @spammer on live: spam');
assert.strictEqual(ctx.say({ actor_subject: 'usr_x', action: 'paste.deleted', target_type: 'paste', target_id: 'k3f9Qa', service: 'community' }), 'Staff paste deleted paste k3f9Qa on community');
assert.strictEqual(ctx.say({ action: 'interaction.refund', service: 'tips' }), 'The system interaction refund something on tips');
assert.ok(src.includes('${esc(modlogSentence(e))}'), 'the row shows the sentence, escaped');
console.log('moderation log: who, what and to whom, by name');
