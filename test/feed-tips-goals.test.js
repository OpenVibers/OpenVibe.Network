'use strict';
// Tips#484 FIX (Network card side): distinct goals of one creator share the /u/<subject>/goals address and must
// stay separate cards; a goal description is text and never turns a markdown/URL string into the card's picture.
const assert = require('assert');
const { cardOf, oneCardPerPage, clean } = require('../server/feed/card');

const SUBJECT = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const at = '2026-12-20T10:00:00.000Z';
const row = (id, title, text) => ({
    source_service: 'tips', source_type: 'goal', source_id: id, kind: 'update', title, text,
    url: `https://openvibe.tips/u/${SUBJECT}/goals`, site: 'tips', site_name: 'Tips', origin: 'system',
    actor_subject: null, visibility: 'public', occurred_at: at, counts: {},
});
const active = cardOf(row('tgoal_active000000001', 'New microphone', '12.00 of 50.00 Vibes (24%) · A clear mic for late-night streams.'));
const closed = cardOf(row('tgoal_closed000000001', 'Studio chair', '0.00 of 20.00 Vibes (0%) · closed · Ergonomic chair.'));
assert.notStrictEqual(active.id, closed.id);
const kept = oneCardPerPage([active, closed]);
assert.deepStrictEqual(kept.map((c) => c.id), [active.id, closed.id], 'two distinct goals at the same creator link stay two cards');
assert.strictEqual(kept.length, 2);

// Long description text: the card keeps the progress/status at the start within its 280-character bound.
const long = cardOf(row('tgoal_long0000000001', 'Long goal', `12.00 of 50.00 Vibes (24%) · ${'detail '.repeat(80)}`));
assert.ok(long.text.length <= 280);
assert.ok(long.text.startsWith('12.00 of 50.00 Vibes (24%)'), 'progress stays visible under the card text bound');

// A description with markdown image/link syntax is words only: no unintended card picture and no image URL in text.
const markdown = cardOf(row('tgoal_md000000000001', 'Markdown goal',
    '50% funded · ![chart](https://evil.example/goal-chart.png) [details](https://evil.example/details) see ![](https://evil.example/second.png) more'));
assert.strictEqual(markdown.media, null, 'a description URL never becomes the goal card image');
assert.ok(!String(markdown.text).includes('evil.example'), 'image and link URLs are not kept as card text');
assert.ok(markdown.text.includes('50% funded'), 'progress stays visible');
assert.strictEqual(clean(' ![x](https://evil.example/x.png) ', 280), '![x](https://evil.example/x.png)', 'card clean itself is text-only; goal handling strips markdown pictures');

console.log('feed-tips-goals: distinct goals stay separate cards and descriptions stay text');
process.exit(0);
