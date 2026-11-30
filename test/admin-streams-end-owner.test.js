'use strict';
// The admin Streams tab offers "End broadcast" to the owner only (plan §K.12, the owner 11-13: only the owner ends
// someone's broadcast; Live refuses it to other staff since Live #1109). Another admin sees why there is no button.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'moderation.js'), 'utf8');
const row = /\$\{currentUser && currentUser\.is_owner \? `([\s\S]*?)` : '([^']*)'\}/.exec(src);
assert.ok(row, 'the action cell depends on the owner');
assert.match(row[1], /onclick="endStream\('\$\{s\.id\}'\)"/, 'the owner gets the button');
assert.match(row[1], /Disconnects viewers; the streamer must restart to resume\./, 'and its help');
assert.strictEqual(row[2], '<span class="muted">Only the owner ends a broadcast</span>', 'another admin is told why');

// Drawn for real: the template with an owner and with another admin.
const cell = (owner) => vm.runInNewContext('`' + '${currentUser && currentUser.is_owner ? `' + row[1] + '` : \'' + row[2] + '\'}' + '`', { currentUser: { is_owner: owner }, s: { id: 7 } });
assert.ok(cell(true).includes("endStream('7')"));
assert.ok(!cell(false).includes('endStream') && cell(false).includes('Only the owner ends a broadcast'));
console.log('admin streams: End broadcast is the owner\'s');
