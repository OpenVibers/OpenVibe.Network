'use strict';

const DAY = 86_400_000;
// The fields the pinned common.action-item@1 names. Network answers only these, so a field a newer Contracts release
// adds (failure_count, failures) reaches the wire when that release is pinned here, never before.
const ITEM_FIELDS = new Set(Object.keys(require('openvibe-contracts/contracts/common/action-item.v1.json').properties));
const stamp = (item) => Date.parse(item.updated_at);
const kind = (item) => JSON.stringify([item.service, item.skill || item.kind]);
const work = (item) => JSON.stringify([item.service, item.work_key || [item.skill || item.kind, item.title]]);

/** Apply the same lifetime, resolution and grouping rules before counting or truncating the list. */
function visibleBuckets(buckets, { now, clearedThrough = 0 }) {
    const midnight = new Date(now).setUTCHours(0, 0, 0, 0);
    const successes = new Map();
    for (const item of buckets.done) successes.set(work(item), Math.max(successes.get(work(item)) || 0, stamp(item)));
    const groups = new Map();
    const failures = buckets.failed.filter((item) => item.state !== 'cancelled' && item.actionable !== false
        && !(item.origin === 'service' && item.actionable !== true)
        && stamp(item) > Math.max(now - 7 * DAY, clearedThrough)
        && !(successes.get(work(item)) >= stamp(item)));
    failures.sort((a, b) => stamp(b) - stamp(a));
    for (const item of failures) {
        const key = JSON.stringify([kind(item), item.run_error && item.run_error.code || 'unknown']);
        let group = groups.get(key);
        if (!group) {
            group = { ...item, failure_count: 0, failures: [] };
            groups.set(key, group);
        }
        group.failure_count += 1;
        if (group.failures.length < 50) group.failures.push({ id: item.id, at: item.updated_at, href: item.href });
    }
    return { ...buckets, failed: [...groups.values()], done: buckets.done.filter((item) => stamp(item) >= midnight
        && stamp(item) <= now && item.origin !== 'service') };
}

/** One answered item, cut to the fields its pinned contract allows (it forbids any other). */
function onContract(item, fields = ITEM_FIELDS) {
    return Object.fromEntries(Object.entries(item).filter(([key]) => fields.has(key)));
}

module.exports = { visibleBuckets, onContract };
