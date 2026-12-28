'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Exercise the parser registrations from the entry point without starting a server or reading bodies.
const source = fs.readFileSync(require.resolve('../server/index'), 'utf8');
const start = source.indexOf('const jsonBody =');
const end = source.indexOf('// ── CORS', start);
assert.ok(start >= 0 && end > start);
const stack = [];
const parsed = [];
const generator = {
    MOUNT: '/api/v1/agent',
    claimBody: () => 'claim',
    ownsBody: (req) => req.claimed,
};
vm.runInNewContext(source.slice(start, end), {
    require(name) {
        assert.equal(name, './agent-generate');
        return generator;
    },
    app: { use: (...args) => stack.push(args) },
    express: {
        json: ({ limit }) => () => parsed.push(limit),
        urlencoded: () => () => parsed.push('form'),
    },
});

assert.deepEqual(stack.shift(), [generator.MOUNT, 'claim']);
function parsers(method, path, claimed = false) {
    parsed.length = 0;
    for (const [middleware] of stack) middleware({ method, path, claimed }, {}, () => {});
    return parsed.slice();
}

assert.deepEqual(parsers('QUERY', '/.well-known/search'), [], 'search owns the raw QUERY body');
assert.deepEqual(parsers('POST', '/api/v1/agent/generate', true), [], 'generator owns its claimed body');
assert.deepEqual(parsers('POST', '/API/V1/Connections'), [], 'connections owns its body');
assert.deepEqual(parsers('POST', '/ordinary'), ['1mb', 'form']);

// Main's reasons for the search and Connections exclusions stay beside the code they explain (a merge once
// replaced them with the generator's summary).
const block = source.slice(start, end);
for (const line of [
    '// QUERY bodies belong to the search facade, which reads plain text or JSON itself as raw UTF-8. Leaving them',
    '// to the generic parsers replaces a text/plain body with {} before the facade can read it.',
    '// Connections mounts its own 32 KiB JSON parser and error shape; the global parser would bypass both.',
    '// Express routes case-insensitively, so the parser exclusion must too (an uppercase path is the same route).',
]) assert.ok(block.includes(line), `server/index.js keeps: ${line}`);
