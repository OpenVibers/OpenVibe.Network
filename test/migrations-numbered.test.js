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
// A database may have applied main's 0168-0177 already, and the runner refuses a file numbered below an applied one ("is
// older than applied migration"), so the history AI migrations take the numbers after main's 0177, all three.
const historyAi = ['0178_history_ai_analysis.sql', '0179_history_sensitive.sql', '0180_history_ai_pending.sql'];
assert.deepStrictEqual(historyAi.filter((f) => !files.includes(f)), [], 'the history AI migrations sit after main\'s 0177');
assert.deepStrictEqual(files.filter((f) => /_history_(ai_analysis|sensitive|ai_pending)\.sql$/.test(f) && !historyAi.includes(f)), [], 'and nowhere else');
assert.ok(files.includes('0174_mesh_domains_recheck.sql'), 'main\'s 0174 is below them');
assert.ok(files.includes('0177_erased_account_emails.sql'), 'main\'s 0177 is below them');
// Network#1572's egress migration first took 0132, which main's 0132_today_event_states.sql also holds; it moves past
// main's 0180 and the 0181-0184 that open #1555 then held, so neither the duplicate nor the older-than-applied refusal fires.
assert.ok(files.includes('0185_link_egress_assign_gen.sql'), 'the egress assignment migration sits after main\'s 0180');
assert.deepStrictEqual(files.filter((f) => /_link_egress_assign_gen\.sql$/.test(f) && f !== '0185_link_egress_assign_gen.sql'), [], 'and nowhere else');
// #1555's topic alert migrations were 0181-0184; production applied 0185 and 0186 first, so they move after 0186, in order
// (and its daily limit follows them as 0191).
const topic = ['0187_topic_follows.sql', '0188_topic_alert_sent.sql', '0189_topic_alert_items.sql', '0190_topic_alert_retention.sql', '0191_topic_alert_daily.sql'];
assert.deepStrictEqual(topic.filter((f) => !files.includes(f)), [], 'the topic alert migrations sit after main\'s 0186');
assert.deepStrictEqual(files.filter((f) => /_topic_(follows|alert_sent|alert_items|alert_retention|alert_daily)\.sql$/.test(f) && !topic.includes(f)), [], 'and nowhere else');
console.log(`migrations: ${files.length} files, each number used once`);
