'use strict';
/**
 * The DNS-AID runbook stays in step with the generator (plan-agent-web item 16, second half of #1557):
 * docs/dns-aid-runbook.md names the record shapes server/dnsaid.js renders, where each zone's endpoints
 * come from (only surfaces the host really serves), how to publish, how to verify over DoH, and rollback.
 *   node test/dnsaid-runbook.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const runbook = fs.readFileSync(path.join(__dirname, '..', 'docs', 'dns-aid-runbook.md'), 'utf8');
for (const needle of [
    'server/dnsaid.js',
    'zoneText(',
    '_agents.',
    'SVCB',
    '_index._agents.',
    'dns.google/resolve',
    'type=SVCB',
    'Rollback',
]) {
    assert.ok(runbook.includes(needle), `runbook names ${needle}`);
}
assert.ok(/only surfaces .* (really serves|the host)/i.test(runbook), 'endpoints come only from surfaces the host really serves');

console.log('dnsaid-runbook: record shapes, sources, publish/verify/rollback named');
