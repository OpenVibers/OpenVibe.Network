'use strict';
const assert = require('node:assert/strict');
const { visibleBuckets } = require('../server/actions/visible');
const DAY = 86400000;
const now = Date.parse('2026-12-26T12:00:00Z');
const item = (id, ago, extra = {}) => ({ id, service: 'ai', kind: 'ai_run', skill: 'blog.draft_post', title: 'Draft a blog post',
    work_key: 'draft-a', updated_at: new Date(now - ago * DAY).toISOString(), bucket: 'failed', state: 'failed',
    href: `https://ai.openvibe.services/runs/${id}`, run_error: { code: 'ai.resting' }, ...extra });
const buckets = { running: [], waiting: [], scheduled: [], done: [], failed: [] };
const failures = Array.from({ length: 19 }, (_, i) => item(`r${i}`, 4 + i / 100));
let out = visibleBuckets({ ...buckets, failed: failures }, { now });
assert.equal(out.failed.length, 1);
assert.equal(out.failed[0].failure_count, 19);
assert.equal(out.failed[0].failures.length, 19);
assert.equal(out.failed[0].id, 'r0', 'the most recent run is the single retry target');
out = visibleBuckets({ ...buckets, failed: [...failures, item('different', 1, { run_error: { code: 'output.empty' } }), item('other-work', 1, { skill: 'image.make' })] }, { now });
assert.equal(out.failed.length, 3, 'different reasons and work kinds stay separate');
out = visibleBuckets({ ...buckets, failed: failures, done: [item('ok', 3, { bucket: 'done', state: 'succeeded' })] }, { now });
assert.equal(out.failed.length, 0, 'a later success resolves the same work');
assert.equal(out.done.length, 0, 'a success from an earlier day is not done today');
out = visibleBuckets({ ...buckets, failed: failures, done: [item('unrelated', 0, { bucket: 'done', state: 'succeeded', work_key: 'draft-b' })] }, { now });
assert.equal(out.failed.length, 1, 'success on unrelated input does not hide failures');
assert.equal(out.done.length, 1);
assert.equal(visibleBuckets({ ...buckets, failed: failures }, { now: now + 4 * DAY }).failed.length, 0);
assert.equal(visibleBuckets({ ...buckets, failed: failures }, { now, clearedThrough: now }).failed.length, 0);
assert.equal(visibleBuckets({ ...buckets, failed: [item('new', -0.1)] }, { now: now + DAY, clearedThrough: now }).failed.length, 1);
assert.equal(visibleBuckets({ ...buckets, failed: [item('automatic', 1, { origin: 'service' }), item('cancelled', 1, { state: 'cancelled' })] }, { now }).failed.length, 0);
assert.equal(visibleBuckets({ ...buckets, failed: [item('needs-person', 1, { origin: 'service', actionable: true })] }, { now }).failed.length, 1);
console.log('failures group, resolve, expire and stay cleared; automatic work appears only when actionable');
