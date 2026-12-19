'use strict';

// Reference policy only. No callers, DB, subscription, timers, or production reader.
// Its three synchronous authority methods stand for a single trusted, current,
// complete source view; a raw event/envelope is not any of those proofs.
const HOUR = 3600000;
const WINDOW_HOURS = 24;
const MAX_RECEIPTS_PER_HOUR = 4096;
const MAX_TIME = Date.UTC(9999, 11, 31, 23, 59);
const RECEIPT = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const SITES = new Set(['ai', 'blog', 'bot', 'codes', 'live', 'media']);
const KINDS = new Set(['agent_work', 'ai_run', 'ai_clip', 'chat_summary', 'blog_draft', 'image', 'coding_task', 'lending']);

const wholeHour = ms => Math.floor(ms / HOUR) * HOUR;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const unavailable = () => ({ status: 'unavailable', buckets: [] });
const timeMs = v => Number.isSafeInteger(v) && v >= 0 && v <= MAX_TIME;

function createReferenceRollup({ authority, clock, maxReceiptsPerHour = MAX_RECEIPTS_PER_HOUR } = {}) {
    if (!authority || ['lookupPublic', 'verifyWindow', 'verifyBucket'].some(key => typeof authority[key] !== 'function') || typeof clock !== 'function') {
        throw new TypeError('A closed-hour reference rollup requires an explicit authority and clock');
    }
    if (!Number.isInteger(maxReceiptsPerHour) || maxReceiptsPerHour < 1 || maxReceiptsPerHour > MAX_RECEIPTS_PER_HOUR) {
        throw new RangeError('Invalid per-hour receipt bound');
    }
    const hours = new Map();
    const receipts = new Map(); // Only accepted opaque IDs, bucket coordinates and action count, never the envelope.
    let last = -1;

    function sample() {
        let now;
        try { now = clock(); } catch { return null; }
        if (!timeMs(now) || now < last) return null;
        last = now;
        const to = wholeHour(now), from = to - WINDOW_HOURS * HOUR;
        for (const [hour, bucketSet] of hours) {
            if (hour >= from) continue;
            for (const id of bucketSet.ids) receipts.delete(id);
            hours.delete(hour);
        }
        return { now, from, to };
    }

    function verify(method, input) {
        try {
            const proof = authority[method](Object.freeze(input));
            if (proof && typeof proof.then === 'function') {
                // Async answers are not one synchronous source view. Consume a rejection without using it.
                void Promise.resolve(proof).catch(() => {});
                return null;
            }
            return proof;
        } catch { return null; }
    }

    function accept(eventId) {
        if (typeof eventId !== 'string' || !RECEIPT.test(eventId)) return 'unverified';
        const time = sample();
        if (!time) return 'unavailable';
        const { now, to } = time;
        const row = verify('lookupPublic', { eventId, now });
        if (!exact(row, ['status', 'checkedAt', 'site', 'kind', 'at', 'actions']) ||
            row.status !== 'verified_public' || row.checkedAt !== now ||
            !SITES.has(row.site) || !KINDS.has(row.kind) || !timeMs(row.at) || row.at % 60000 !== 0 ||
            row.at > now || !Number.isSafeInteger(row.actions) || row.actions < 1) return 'unverified';
        const hour = wholeHour(row.at);
        const key = row.site + '/' + row.kind;
        const previous = receipts.get(eventId);
        if (previous) {
            if (previous.hour === hour && previous.key === key && previous.actions === row.actions) return 'duplicate';
            // A stable ID changing its contribution makes that entire original bucket uncertain.
            previous.bucket.blocked = 'uncertain';
            return 'conflict';
        }
        if (hour !== to) return 'outside_open_hour';

        let bucketSet = hours.get(hour);
        if (!bucketSet) {
            bucketSet = { ids: new Set(), buckets: new Map(), overflow: false };
            hours.set(hour, bucketSet);
        }
        if (bucketSet.overflow || bucketSet.ids.size >= maxReceiptsPerHour) {
            bucketSet.overflow = true; // Never publish a truncated hour as though it were complete.
            return 'unavailable';
        }
        let bucket = bucketSet.buckets.get(key);
        if (!bucket) {
            bucket = { site: row.site, kind: row.kind, ids: [], actions: 0, blocked: null, published: false };
            bucketSet.buckets.set(key, bucket);
        }
        if (bucket.blocked) return 'unavailable';
        if (!Number.isSafeInteger(bucket.actions + row.actions)) {
            bucket.blocked = 'uncertain';
            return 'unavailable';
        }
        bucket.actions += row.actions;
        bucket.ids.push(eventId);
        bucketSet.ids.add(eventId);
        receipts.set(eventId, { hour, key, actions: row.actions, bucket });
        return 'accepted';
    }

    function readClosed() {
        const time = sample();
        if (!time) return unavailable();
        const { now, from, to } = time;
        const covered = verify('verifyWindow', { now, from, to });
        if (!exact(covered, ['status', 'checkedAt']) || covered.status !== 'complete' || covered.checkedAt !== now) {
            for (const [hour, entry] of hours) {
                if (hour >= to) continue;
                for (const bucket of entry.buckets.values()) {
                    if (bucket.published && !bucket.blocked) bucket.blocked = 'uncertain';
                }
            }
            return unavailable();
        }

        const candidate = [];
        let uncertain = false;
        for (const [hour, entry] of hours) {
            if (hour >= to) continue;
            if (entry.overflow) { uncertain = true; continue; }
            for (const bucket of entry.buckets.values()) {
                if (bucket.blocked) {
                    if (bucket.blocked === 'uncertain') uncertain = true;
                    continue;
                }
                const proof = verify('verifyBucket', {
                    eventIds: Object.freeze([...bucket.ids]), site: bucket.site, kind: bucket.kind, hour, now,
                });
                if (exact(proof, ['status', 'checkedAt']) && proof.status === 'withdrawn' && proof.checkedAt === now) {
                    bucket.blocked = 'withdrawn';
                    continue; // Do not subtract or expose a revised total, even if a source becomes public again.
                }
                if (!exact(proof, ['status', 'checkedAt', 'cohortAtLeastThree']) || proof.status !== 'verified_public' ||
                    proof.checkedAt !== now || typeof proof.cohortAtLeastThree !== 'boolean') {
                    bucket.blocked = 'uncertain';
                    uncertain = true;
                    continue;
                }
                if (bucket.actions >= 3 && !proof.cohortAtLeastThree) {
                    // Three actions could be one person. Never claim a large count is "a few" or
                    // later publish that previously withheld bucket as the cohort judgment changes.
                    bucket.blocked = bucket.published ? 'withdrawn' : 'cohort';
                    continue;
                }
                candidate.push({ bucket, row: {
                    site: bucket.site, kind: bucket.kind, hour: new Date(hour).toISOString(),
                    count: bucket.actions < 3 ? 'a few' : bucket.actions,
                } });
            }
        }
        if (uncertain) return unavailable();
        for (const { bucket } of candidate) bucket.published = true;
        const buckets = candidate.map(({ row }) => row);
        buckets.sort((a, b) => b.hour.localeCompare(a.hour) || a.site.localeCompare(b.site) || a.kind.localeCompare(b.kind));
        return { status: 'available', buckets };
    }

    return Object.freeze({ accept, readClosed });
}

module.exports = { createReferenceRollup };
