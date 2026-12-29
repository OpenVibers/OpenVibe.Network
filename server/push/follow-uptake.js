'use strict';

// Go-live alerts after a Follow: did people add a device for alerts soon after following?
// Sent notices say nothing about this (Network sent 530 STREAM_LIVE notices in a week while 2 of 426 people had push
// on, 10-23). After a Follow, Live's channel offers "Turn on alerts on this device" (Live#332), on any device of theirs
// that is not on yet. Network is not told whether a device was turned on from that offer, from the bell's switch or
// anywhere else, so this is a time proxy, read from the rows themselves and labelled as one (measure: 'time_proxy'):
//   - followers: people with a follow that started in the window and is still on (an unfollow rewrites created_at);
//   - already_on: of them, those with a device subscription older than their first follow in the window;
//   - turned_on: those who added a device within a day after any of their follows in the window (a later follow, and
//     a further device beside one already on, count too);
//   - another_device: of turned_on, those who already had a device (already_on);
//   - pending: no device added yet while a follow's day is still running: not counted as not taken;
//   - decided: followers - pending, the base of uptake_pct (turned_on / decided);
//   - devices_added: device subscriptions created in the window, for any reason;
// and now: people with alerts on at least one device, and those devices. Counts only, never a person.
// push_subscriptions.created_at is 'YYYY-MM-DD HH:MI:SS' (whole seconds) and user_follows.created_at is ISO with
// milliseconds: both go through ov_ts, and the follow is cut to the second so a subscription in the same second counts
// as after it. A device registered again keeps its created_at (push-service subscribe), so a refresh is not an add;
// a removed device is not counted, and a browser that replaces its endpoint reads as a device added.
// by_source is the direct measure (measure: 'source'): devices new to their person, counted by where the page said they
// were turned on from (push_uptake_daily; push-service subscribe), so follow_offer is the uptake of the Follow offer
// itself. counted_since is the first day a page said a source, offer_counted_since the first day one said
// 'follow_offer': before it the offer is not counted (its devices are among 'unknown'), not zero. since says the same
// for every source: a said source from the first day a page said it, 'unknown' and total from the table's first day.
// A week that ends on or before a source's since (or a source with none) is null, not 0: unmeasured is not zero. A day
// before the table, or a device whose page does not say, is not a guess, it is 'unknown' or missing.

const WINDOW_DAYS = 7;
const UPTAKE_HOURS = 24;

function utcDay(now, back) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back)).toISOString().slice(0, 10);
}

/** One window [from, to) of UTC days, as seen at `nowTs` ('YYYY-MM-DD HH:MI:SS', UTC). */
async function windowCounts(db, from, to, nowTs) {
    const row = await db.prepare(`
        WITH fl AS (
            SELECT uf.follower_subject, date_trunc('second', ov_ts(uf.created_at)) AS at
            FROM user_follows uf
            WHERE uf.active = 1 AND uf.created_at >= ? AND uf.created_at < ?
        ), f AS (
            SELECT fl.follower_subject, (SELECT MIN(u.id) FROM users u WHERE u.subject_id = fl.follower_subject) AS user_id,
                   COUNT(*)::bigint AS n, MIN(fl.at) AS first_at, MAX(fl.at) AS last_at
            FROM fl GROUP BY fl.follower_subject
        ), g AS (
            SELECT f.n,
                   EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = f.user_id AND ov_ts(p.created_at) < f.first_at) AS before,
                   EXISTS (SELECT 1 FROM fl JOIN push_subscriptions p ON p.user_id = f.user_id
                           WHERE fl.follower_subject = f.follower_subject
                             AND ov_ts(p.created_at) >= fl.at AND ov_ts(p.created_at) < fl.at + interval '${UPTAKE_HOURS} hours') AS after,
                   f.last_at + interval '${UPTAKE_HOURS} hours' > ov_ts(?) AS open
            FROM f
        )
        SELECT COALESCE(SUM(n), 0)::bigint AS follows, COUNT(*)::bigint AS followers,
               COUNT(*) FILTER (WHERE before)::bigint AS already_on,
               COUNT(*) FILTER (WHERE after)::bigint AS turned_on,
               COUNT(*) FILTER (WHERE after AND before)::bigint AS another_device,
               COUNT(*) FILTER (WHERE open AND NOT after)::bigint AS pending,
               (SELECT COUNT(*) FROM push_subscriptions WHERE created_at >= ? AND created_at < ?)::bigint AS devices_added
        FROM g`).get(from, to, nowTs, from, to);
    const n = (k) => Number(row && row[k]) || 0;
    const followers = n('followers'), turnedOn = n('turned_on'), pending = n('pending');
    const decided = followers - pending;
    return {
        from, to, follows: n('follows'), followers, already_on: n('already_on'),
        turned_on: turnedOn, another_device: n('another_device'), pending, decided,
        uptake_pct: decided > 0 ? Math.round((turnedOn / decided) * 1000) / 10 : null,
        devices_added: n('devices_added'),
    };
}

const SOURCES = ['follow_offer', 'bell', 'settings', 'unknown'];
const SAID = SOURCES.filter((k) => k !== 'unknown');

// A source's cell in a week [from, to) is measured only if counting for it had started before the week ended.
function sourceCounts(rows, from, to, since) {
    const sum = Object.fromEntries(SOURCES.map((k) => [k, 0]));
    for (const r of rows) {
        if (r.day < from || r.day >= to) continue;
        sum[SOURCES.includes(r.source) ? r.source : 'unknown'] += Number(r.added) || 0;
    }
    sum.total = SOURCES.reduce((a, k) => a + sum[k], 0);
    const out = { from, to };
    for (const k of [...SOURCES, 'total']) out[k] = since[k] && since[k] < to ? sum[k] : null;
    return out;
}

/** This week (the last seven UTC days, today included), the seven before, and who has alerts on now. */
async function followAlertUptake(db, { now = new Date() } = {}) {
    const tomorrow = utcDay(now, -1), current = utcDay(now, WINDOW_DAYS - 1), previous = utcDay(now, 2 * WINDOW_DAYS - 1);
    const nowTs = now.toISOString().slice(0, 19).replace('T', ' ');
    const [thisWeek, lastWeek, nowRow, srcRows, firstRows] = await Promise.all([
        windowCounts(db, current, tomorrow, nowTs),
        windowCounts(db, previous, current, nowTs),
        db.prepare('SELECT COUNT(DISTINCT user_id)::bigint AS people, COUNT(*)::bigint AS devices FROM push_subscriptions').get(),
        db.prepare('SELECT day, source, SUM(added)::bigint AS added FROM push_uptake_daily WHERE day >= ? AND day < ? GROUP BY day, source').all(previous, tomorrow),
        // The first day of each source with a device; 'unknown' (every client before a page says one) or a retired name
        // does not start a said source's count.
        db.prepare('SELECT source, MIN(day) AS day FROM push_uptake_daily WHERE added > 0 GROUP BY source').all(),
    ]);
    const first = Object.fromEntries(firstRows.map((r) => [r.source, r.day]));
    const minDay = (days) => days.filter(Boolean).sort()[0] || null;
    const since = Object.fromEntries(SAID.map((k) => [k, first[k] || null]));
    since.unknown = since.total = minDay(Object.values(first));
    const srcThis = sourceCounts(srcRows, current, tomorrow, since), srcLast = sourceCounts(srcRows, previous, current, since);
    return {
        measure: 'time_proxy',
        uptake_hours: UPTAKE_HOURS,
        this_week: thisWeek, last_week: lastWeek,
        by_source: {
            measure: 'source', counted_since: minDay(SAID.map((k) => since[k])), offer_counted_since: since.follow_offer,
            since, this_week: srcThis, last_week: srcLast,
        },
        now: { people_with_push: Number(nowRow && nowRow.people) || 0, devices: Number(nowRow && nowRow.devices) || 0 },
    };
}

module.exports = { followAlertUptake, UPTAKE_HOURS };
