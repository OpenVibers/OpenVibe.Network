'use strict';
// The admin Audit tab reads as sentences (plan §K.2; 11-29: codes such as user_rename beside raw JSON, under 12,549
// sign-ins). The sentence builder runs for real here; the API leaves sign-ins out when asked (?signins=0).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'moderation.js'), 'utf8');
const from = src.indexOf('const ROLE_WORDS');
const to = src.indexOf('let auditSignins');
assert.ok(from > 0 && to > from, 'the sentence builder is in moderation.js');
const ctx = {};
vm.createContext(ctx);
vm.runInContext(src.slice(from, to) + '\nthis.auditSentence = auditSentence; this.auditDetails = auditDetails;', ctx);
const say = (action, details, username = 'alex') => ctx.auditSentence({ action, username, details: details == null ? null : JSON.stringify(details) });

assert.strictEqual(say('user_rename', { from: 'goosely', to: 'alex', targetId: 1 }), 'alex renamed @goosely to @alex');
assert.strictEqual(say('user_role_change', { role: 'global_mod', targetId: 7 }), 'alex made account #7 a global moderator');
assert.strictEqual(say('user_ban', { targetId: 9, reason: 'spam' }), 'alex banned account #9: spam');
assert.strictEqual(say('user_sign_out', { targetId: 1 }), "alex ended account #1's sessions on every device");
assert.strictEqual(say('user_email_change', { from: 'a@b.co', to: 'c@d.co', targetUsername: 'mira' }), 'alex changed the email address of mira', 'no address in the sentence');
assert.strictEqual(say('broadcast_notification', { title: 'Hello', recipients: 40 }), 'alex sent everyone a notice: "Hello" (40 people)');
assert.strictEqual(say('something.new', null, null), 'Someone: something new', 'an unknown action reads as its words');
assert.strictEqual(say('user_ban', 'not-json'), 'alex banned an account');
assert.ok(!ctx.auditDetails({ details: JSON.stringify({ from: 'a@b.co', to: 'c@d.co' }) }).includes('@'), 'details never show an address');

const routes = fs.readFileSync(path.join(__dirname, '..', 'server', 'admin', 'routes.js'), 'utf8');
assert.match(routes, /const quiet = req\.query\.signins === '0';/);
assert.match(routes, /WHERE a\.action NOT IN \('signin_started', 'signin'\)/);
assert.match(src, /&signins=0/, 'the tab asks without sign-ins unless the box is ticked');
console.log('admin audit: sentences people read, sign-ins on request, no addresses');
