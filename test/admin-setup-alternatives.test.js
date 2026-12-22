'use strict';
// Setup: options for one job are alternatives (12-05, the owner: "so much is not enabled … all confusing"). With Amazon
// SES sending mail, Brevo and SMTP are optional, not "needed"; a half-set option stays needed; unrelated setup rows
// (a DMCA agent next to a connected row) are untouched.
const assert = require('assert');
const { keyRow, settleAlternatives } = require('../server/admin/setup');

const owner = { 'x-owner-input': { group: 'mail' } };
const prop = (title, feature) => ({ ...owner, title, type: 'string', 'x-required-for': feature });
const ns = (namespace, values, properties) => ({ namespace, values, schema: { properties } });
const rowsOf = (service, n) => Object.entries(n.schema.properties).map(([k, p]) => keyRow(service, n, k, p, new Map()));

const mail = ns('mail.sending', { ses_access_key_id: 'AKIAEXAMPLE', ses_secret_access_key: 'set-secret', smtp_host: 'smtp.example.net' }, {
    ses_access_key_id: prop('Amazon SES access key ID', 'Sending mail through Amazon SES'),
    ses_secret_access_key: prop('Amazon SES secret access key', 'Sending mail through Amazon SES'),
    brevo_api_key: prop('Brevo API key', 'Sending mail through Brevo'),
    smtp_host: prop('SMTP host', 'Sending mail through an SMTP relay'),
    smtp_password: prop('SMTP password', 'Sending mail through an SMTP relay'),
});
const legal = ns('network.setup', { csam_scanning: 'on' }, {
    csam_scanning: prop('Turn on CSAM scanning', 'Finding known abuse imagery'),
    dmca_agent: prop('Name a DMCA agent', 'Safe harbour for what people upload'),
});
const gpus = ns('ai.gpus', {}, { runpod_key: prop('RunPod API key', 'Renting GPUs'), vast_key: prop('Vast.ai API key', 'Renting GPUs'),
    lambda_key: prop('Lambda Labs API key', 'Renting GPUs'), monthly_cap: { ...prop('Most the GPUs may cost in a month', 'Renting GPUs'), type: 'integer' } });

const rows = settleAlternatives([...rowsOf('mail', mail), ...rowsOf('network', legal), ...rowsOf('ai', gpus)]);
const state = (title) => rows.find((r) => r.title === title).state;
assert.strictEqual(state('Amazon SES access key ID'), 'connected');
assert.strictEqual(state('Brevo API key'), 'optional', 'SES sends: Brevo is an alternative');
assert.strictEqual(state('SMTP password'), 'needed', 'SMTP is half set: it stays needed until complete');
assert.strictEqual(state('Name a DMCA agent'), 'needed', 'not an alternatives group: untouched');
assert.strictEqual(state('RunPod API key'), 'needed', 'no GPU cloud connected yet: still needed');
assert.strictEqual(rows.find((r) => r.title === 'Brevo API key').alternative, true);
// 12-06: nothing in the group yet: ONE option is needed (and says how many others would do), not every one
assert.strictEqual(state('Vast.ai API key'), 'optional', 'one GPU cloud is the job, not all of them');
assert.strictEqual(state('Lambda Labs API key'), 'optional');
assert.strictEqual(rows.find((r) => r.title === 'RunPod API key').alternatives, 2, 'the needed one names the others');
assert.strictEqual(state('Most the GPUs may cost in a month'), 'optional', 'a cap matters once a provider is there');
assert.strictEqual(rows.filter((r) => r.namespace === 'ai.gpus' && r.state === 'needed').length, 1);

// Plan 332: a saved key the service can test is Not tested until a test passes, yet it still covers its group: the other
// mail options stay optional, not "needed", while the owner tests the one he chose.
const testable = (title, feature) => ({ ...prop(title, feature), 'x-owner-input': { group: 'mail', test: true } });
const staged = ns('mail.sending', { postmark_token: { redacted: true, fingerprint: 'fp1' } }, {
    postmark_token: testable('Postmark server token', 'Sending mail through Postmark'),
    brevo_api_key: prop('Brevo API key', 'Sending mail through Brevo'),
});
const stagedRows = settleAlternatives(rowsOf('mail', staged));
assert.strictEqual(stagedRows[0].state, 'untested', 'saved, never tested: Not tested, not Connected');
assert.strictEqual(stagedRows[1].state, 'optional', 'it still covers the group');
const { triedDigest } = require('../server/admin/ai-config-proxy');
const stagedDigest = triedDigest('mail', 'mail.sending', 'postmark_token', staged.values.postmark_token, null);
const passed = new Map([['mail|mail.sending|postmark_token', [{ passed: true, outcome: 'passed', message: 'ok', at: null, tried: stagedDigest }]]]);
assert.strictEqual(keyRow('mail', staged, 'postmark_token', staged.schema.properties.postmark_token, passed).state, 'connected', 'Connected once a test of this value passed');
const unproven = new Map([['mail|mail.sending|postmark_token', [{ passed: true, outcome: 'passed', message: 'ok', at: null, tried: null }]]]);
assert.strictEqual(keyRow('mail', staged, 'postmark_token', staged.schema.properties.postmark_token, unproven).state, 'untested', 'a pass with no digest of what it tried proves nothing');
assert.strictEqual(rows.find((r) => r.title === 'Amazon SES access key ID').state, 'connected', 'a value the service cannot test is unchanged');
console.log('setup alternatives: one connected option makes the others optional; half-set and unrelated rows stay: passed');
