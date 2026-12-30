'use strict';
// The front door's Right now quotes AI text that describes a person (the owner's rule for public AI text, which left it
// out, ended on 2026-10-31): a recording's AI overview and a paste's title or summary are shown as the service wrote them.
// Adult words are still left out.
//   node test/home-ai-words.test.js
const assert = require('node:assert/strict');
const activity = require('../server/home/activity');

activity.setEnabled(false);

const vod = (id, extra) => ({ id, username: `u${id}`, display_name: `U${id}`, title: `Recording ${id}`, status: 'ready', visibility: 'public', duration_seconds: 4000, created_at: '2026-12-29T10:00:00Z', ...extra });
const recs = activity.recordings({ vods: [
    vod(1, { ai_overview: 'A woman with red hair explains chess openings. Then she plays a game.' }),
    vod(2, { ai_overview: 'He walks through his kitchen wearing an apron.' }),
    vod(3, { ai_overview: 'An NSFW stream of the day.' }),
] });
assert.deepEqual(recs.map((r) => r.about), ['A woman with red hair explains chess openings.', 'He walks through his kitchen wearing an apron.', ''],
    'a recording\'s AI overview is quoted even when it describes a person; adult words still are not');

const paste = (slug, extra) => ({ slug, visibility: 'public', type: 'code', language: 'js', created_at: '2026-12-29T10:00:00Z', ...extra });
const pastes = activity.publicPastes({ pastes: [
    paste('her', { title: 'Her first bash script', ai_summary: 'She loops over files and renames them.' }),
    paste('shot', { title: 'A man at his desk', type: 'screenshot', screenshot_url: 'https://openvibe.media/o/s', ai_summary: 'A man in a blue shirt at a desk.' }),
    paste('adult', { title: 'xxx links' }),
] });
assert.deepEqual(pastes.map((p) => p.title), ['Her first bash script', 'A man at his desk'], 'titles that name a person are listed; adult ones are not');
assert.equal(pastes[0].summary, 'She loops over files and renames them.', 'a text paste\'s AI summary is quoted as written');
assert.equal(pastes[1].summary, '', 'a screenshot\'s card is its picture, with no summary');
assert.equal(activity.LOOKS, undefined, 'the rule\'s word list is gone');
assert.ok(activity.ADULT.test('18+ only'), 'the adult rule stays');
console.log('home-ai-words: ok');
