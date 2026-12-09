'use strict';
/**
 * Plan 7.10 (12-09): Codes publishes a finished benchmark task's scores to Bench (Compare's POST /api/v1/runs) as a
 * verified run. Its publisher (Codes server/domain/bench-publisher.js) asks Network for audience openvibe.bench, scope
 * bench.run.publish, and Network did not grant it, so no run was ever published. On openvibe.bench Codes holds that and
 * the judgement it already cast for races (bench.judgement.cast): no benchmark writes, no rounds.
 */
const assert = require('assert');
const principals = require('../server/identity/principals');

const toBench = principals.DEFAULT_GRANTS.filter((g) => g[0] === 'codes' && g[2] === 'openvibe.bench');
assert.deepStrictEqual(toBench.map((g) => g[1]).sort(), ['bench.judgement.cast', 'bench.run.publish'], `Codes' grants on openvibe.bench: ${toBench.map((g) => g[1]).join(', ')}`);
assert.deepStrictEqual(toBench.find((g) => g[1] === 'bench.run.publish')[3], [], 'publishing carries no extra scopes');
console.log('codes-bench grants: Codes may publish verified runs to Bench, nothing more');
