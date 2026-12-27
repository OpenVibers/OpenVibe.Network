'use strict';
// Every migration takes its own number. The SDK runner refuses a directory where two files share one ("two migrations
// numbered NNNN"), so a branch that adds a migration and then merges main must move to a free number after main's.
//   ov test test/migrations-numbered.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql'));
const byNumber = new Map();
for (const f of files) {
    const m = /^(\d{4,})_[a-z0-9_]+\.sql$/.exec(f);
    assert.ok(m, `${f} is named NNNN_description.sql`);
    byNumber.set(m[1], [...(byNumber.get(m[1]) || []), f]);
}
const shared = [...byNumber.values()].filter((names) => names.length > 1);
assert.deepStrictEqual(shared, [], 'no two migrations share a number');
assert.ok(files.includes('0151_mesh_domains.sql'), 'the mesh domains migration sits after main\'s 0150');
assert.ok(files.includes('0162_sharing_erased_accounts.sql'), 'the sharing erasure migration sits after main\'s 0161, not on its 0157');
assert.ok(files.includes('0167_history_ai_analysis.sql') && files.includes('0168_history_sensitive.sql') && files.includes('0169_history_ai_pending.sql'),
    'the history AI migrations sit after main\'s 0166, not on its 0159-0161');
console.log(`migrations: ${files.length} files, each number used once`);
