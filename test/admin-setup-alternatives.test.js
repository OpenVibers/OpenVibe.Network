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
const gpus = ns('ai.gpus', {}, { runpod_key: prop('RunPod API key', 'Renting GPUs'), vast_key: prop('Vast.ai API key', 'Renting GPUs') });

const rows = settleAlternatives([...rowsOf('mail', mail), ...rowsOf('network', legal), ...rowsOf('ai', gpus)]);
const state = (title) => rows.find((r) => r.title === title).state;
assert.strictEqual(state('Amazon SES access key ID'), 'connected');
assert.strictEqual(state('Brevo API key'), 'optional', 'SES sends: Brevo is an alternative');
assert.strictEqual(state('SMTP password'), 'needed', 'SMTP is half set: it stays needed until complete');
assert.strictEqual(state('Name a DMCA agent'), 'needed', 'not an alternatives group: untouched');
assert.strictEqual(state('RunPod API key'), 'needed', 'no GPU cloud connected yet: still needed');
assert.strictEqual(rows.find((r) => r.title === 'Brevo API key').alternative, true);
console.log('setup alternatives: one connected option makes the others optional; half-set and unrelated rows stay: passed');
