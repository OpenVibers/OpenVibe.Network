'use strict';

// Go-live alerts after a Follow: did people actually turn device alerts on?
// Sent notices say nothing about this (Network sent 530 STREAM_LIVE notices in a week while 2 of 426 people had push
// on, 10-23). After a Follow, Live's channel offers "Turn on alerts on this device" (Live#332); this reads whether that
// offer is taken, from the rows themselves:
//   - followers: people with a follow that started in the window and is still on (an unfollow rewrites created_at);
//   - already_on: of them, those with a device subscription older than their first follow in the window (no offer);
//   - turned_on: of the rest, those with a device subscription created within a day after that follow (uptake);
//   - devices_added: device subscriptions created in the window, for any reason;
// and now: people with alerts on at least one device, and those devices. Counts only, never a person.
// push_subscriptions.created_at is 'YYYY-MM-DD HH:MI:SS' (whole seconds) and user_follows.created_at is ISO with
// milliseconds: both go through ov_ts, and the follow is cut to the second so a subscription in the same second counts
// as after it. A device that subscribes again keeps one row whose created_at moves; a removed device is not counted.

const WINDOW_DAYS = 7;
const UPTAKE_HOURS = 24;

function utcDay(now, back) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back)).toISOString().slice(0, 10);
}

/** One window [from, to) of UTC days: follows, followers, already_on, turned_on, devices_added. */
async function windowCounts(db, from, to) {
    const row = await db.prepare(`
        WITH f AS (
            SELECT uf.follower_subject, MIN(u.id) AS user_id, COUNT(*)::bigint AS n,
                   date_trunc('second', MIN(ov_ts(uf.created_at))) AS first_at
            FROM user_follows uf LEFT JOIN users u ON u.subject_id = uf.follower_subject
            WHERE uf.active = 1 AND uf.created_at >= ? AND uf.created_at < ?
            GROUP BY uf.follower_subject
        ), g AS (
            SELECT f.n,
                   EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = f.user_id AND ov_ts(p.created_at) < f.first_at) AS before,
                   EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = f.user_id AND ov_ts(p.created_at) >= f.first_at
                           AND ov_ts(p.created_at) < f.first_at + interval '${UPTAKE_HOURS} hours') AS after
            FROM f
        )
        SELECT COALESCE(SUM(n), 0)::bigint AS follows, COUNT(*)::bigint AS followers,
               COUNT(*) FILTER (WHERE before)::bigint AS already_on,
               COUNT(*) FILTER (WHERE after AND NOT before)::bigint AS turned_on,
               (SELECT COUNT(*) FROM push_subscriptions WHERE created_at >= ? AND created_at < ?)::bigint AS devices_added
        FROM g`).get(from, to, from, to);
    const n = (k) => Number(row && row[k]) || 0;
    const followers = n('followers'), alreadyOn = n('already_on'), turnedOn = n('turned_on');
    const offered = followers - alreadyOn;
    return {
        from, to, follows: n('follows'), followers, already_on: alreadyOn, could_turn_on: offered, turned_on: turnedOn,
        uptake_pct: offered > 0 ? Math.round((turnedOn / offered) * 1000) / 10 : null,
        devices_added: n('devices_added'),
    };
}

/** This week (the last seven UTC days, today included), the seven before, and who has alerts on now. */
async function followAlertUptake(db, { now = new Date() } = {}) {
    const tomorrow = utcDay(now, -1), current = utcDay(now, WINDOW_DAYS - 1), previous = utcDay(now, 2 * WINDOW_DAYS - 1);
    const [thisWeek, lastWeek, nowRow] = await Promise.all([
        windowCounts(db, current, tomorrow),
        windowCounts(db, previous, current),
        db.prepare('SELECT COUNT(DISTINCT user_id)::bigint AS people, COUNT(*)::bigint AS devices FROM push_subscriptions').get(),
    ]);
    return {
        uptake_hours: UPTAKE_HOURS,
        this_week: thisWeek, last_week: lastWeek,
        now: { people_with_push: Number(nowRow && nowRow.people) || 0, devices: Number(nowRow && nowRow.devices) || 0 },
    };
}

module.exports = { followAlertUptake, UPTAKE_HOURS };
