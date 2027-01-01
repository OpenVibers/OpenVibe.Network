'use strict';

// ═══════════════════════════════════════════════════════════════
// Notification digests — hourly/daily/weekly summaries.
// A category with a digest preference is never emailed one by one:
// this job groups its unread, undismissed notifications and sends one
// email when the period is due, then marks them emailed. Critical
// notifications never wait here (the queue emails them at once).
// Quiet hours always win: no digest is sent inside them. An explicit
// Email off for the category wins over its digest: nothing is mailed, and
// its items are let go (marked emailed) so turning Email on later does not
// mail what came while it was off. The person's choices are read again
// right before each send.
// The 08:00 of a daily or weekly digest is the person's own: the zone of
// their quiet hours while those are on (the window is read in it), else
// the zone saved with the latest digest choice (the device's), else the
// zone of quiet hours saved off, else UTC.
// ═══════════════════════════════════════════════════════════════

const { inQuiet, zoned, rowToConfig, validTimeZone } = require('./quiet-hours');

const DIGEST_PERIODS = new Set(['hourly', 'daily', 'weekly']);
const HOUR_MS = 60 * 60 * 1000;
const MORNING_MIN = 8 * 60;          // 08:00 local; daily and weekly wait for it
const DAILY_GAP_MS = 23 * HOUR_MS;
const WEEKLY_GAP_MS = 6.5 * 24 * HOUR_MS;
const LIST_LIMIT = 20;

/** A stored text timestamp (ov_now() or ISO) as milliseconds, or null. */
function parseStamp(value) {
    if (!value) return null;
    const text = String(value);
    const ms = Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? ms : null;
}

/** An explicit Email off (0, as a number or the string the database hands back); NULL is no choice. */
function emailOff(value) {
    return value != null && Number(value) === 0;
}

/** ov_now()'s shape: UTC 'YYYY-MM-DD HH:MM:SS'. */
function stamp(ms) {
    return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** Whether `period` is due at `nowMs`, reading the last run in the person's own zone. */
function digestDue(period, lastSentAt, nowMs, tz) {
    const last = parseStamp(lastSentAt);
    if (period === 'hourly') return last == null || nowMs - last >= HOUR_MS;
    const local = zoned(nowMs, tz);
    if (local.minute < MORNING_MIN) return false;           // not before 08:00 local
    if (period === 'daily') {
        if (last != null && nowMs - last < DAILY_GAP_MS) return false;
        // One a day: a run earlier the same local day is not repeated.
        return last == null || zoned(last, tz).day !== local.day;
    }
    if (period === 'weekly') return last == null || nowMs - last >= WEEKLY_GAP_MS;
    return false;
}

/**
 * Run every due digest. `now` may be a Date, an ISO string or milliseconds (tests move the clock).
 * Dependencies are explicit so tests and the server share the same code:
 *   runDigests(Date.now(), { db, notificationService, emailService })
 * Returns { sent, skipped }; one person's failure never stops the run.
 */
async function runDigests(now = Date.now(), { db, notificationService, emailService } = {}) {
    if (!db || !notificationService || !emailService) throw new TypeError('runDigests: db, notificationService and emailService are required');
    const nowMs = now instanceof Date ? now.getTime() : typeof now === 'string' ? Date.parse(now) : Number(now);
    if (!Number.isFinite(nowMs)) throw new TypeError('runDigests: invalid now');

    await emailService.ready;
    if (emailService.isEnabled === false) return { sent: 0, skipped: 0 };

    const rows = await db.prepare(`
        SELECT n.id, n.user_id, n.type, n.category, n.sender_id, n.priority, n.title, n.message, n.service, n.url, n.created_at,
               u.email, u.username, u.display_name, u.email_verified, u.email_bounced_at,
               p.digest AS digest_period, p.digest_tz, p.email AS email_choice,
               q.enabled AS quiet_enabled, q.start_min AS quiet_start, q.end_min AS quiet_end, q.tz AS quiet_tz,
               r.last_sent_at
          FROM notifications n
          JOIN notification_preferences p ON p.user_id = n.user_id AND p.category = n.category
          JOIN users u ON u.id = n.user_id
          LEFT JOIN notification_quiet_hours q ON q.user_id = n.user_id
          LEFT JOIN notification_digest_runs r ON r.user_id = n.user_id AND r.period = p.digest
         WHERE n.is_emailed = 0 AND n.is_dismissed = 0 AND n.is_read = 0
           AND p.enabled = 1 AND p.digest IN ('hourly', 'daily', 'weekly')
           AND n.priority != 'critical'
         ORDER BY n.user_id, n.created_at ASC, n.seq ASC
    `).all();
    if (!rows.length) return { sent: 0, skipped: 0 };

    // Email off for the category (an explicit 0; NULL is no choice, and picking a digest is the opt-in): let the
    // item go, only while the category still says Email off at this write.
    const letGo = db.prepare(`
        UPDATE notifications SET is_emailed = 1
         WHERE id = ? AND is_emailed = 0
           AND EXISTS (SELECT 1 FROM notification_preferences p
                        WHERE p.user_id = notifications.user_id AND p.category = notifications.category AND p.email = 0)
    `);
    const choicesNow = db.prepare('SELECT category, enabled, email, digest FROM notification_preferences WHERE user_id = ?');
    // Also read again right before the send: the address (changed, bounced or unverified since the run began) and
    // which items are still waiting (read, dismissed or mailed by another run meanwhile).
    const accountNow = db.prepare('SELECT email, username, display_name, email_verified, email_bounced_at FROM users WHERE id = ?');
    const waitingNow = db.prepare('SELECT id FROM notifications WHERE user_id = ? AND is_emailed = 0 AND is_dismissed = 0 AND is_read = 0');
    // One send per person and period, even when two runs overlap (a slow mail upstream holds one past the next
    // tick): the run moves last_sent_at from the value it read to its own stamp before it sends, and only the run
    // that moved it sends. A send that fails puts the value back, so the next run tries again.
    const claimFirst = db.prepare('INSERT INTO notification_digest_runs (user_id, period, last_sent_at) VALUES (?, ?, ?) ON CONFLICT (user_id, period) DO NOTHING');
    const claimNext = db.prepare('UPDATE notification_digest_runs SET last_sent_at = ? WHERE user_id = ? AND period = ? AND last_sent_at = ?');
    const releaseFirst = db.prepare('DELETE FROM notification_digest_runs WHERE user_id = ? AND period = ? AND last_sent_at = ?');
    const releaseNext = db.prepare('UPDATE notification_digest_runs SET last_sent_at = ? WHERE user_id = ? AND period = ? AND last_sent_at = ?');
    const claim = async (userId, period, before, mine) => Number((before == null
        ? await claimFirst.run(userId, period, mine)
        : await claimNext.run(mine, userId, period, before)).changes) === 1;
    const release = async (userId, period, before, mine) => {
        try {
            if (before == null) await releaseFirst.run(userId, period, mine);
            else await releaseNext.run(before, userId, period, mine);
        } catch (err) { console.warn(`[Digest] ${period} for user ${userId}: could not put the last run back:`, err.message); }
    };

    const users = new Map();
    for (const row of rows) {
        if (emailOff(row.email_choice)) {
            try { await letGo.run(row.id); } catch (err) { console.warn(`[Digest] let go ${row.id} failed:`, err.message); }
            continue;
        }
        const key = String(row.user_id);
        let entry = users.get(key);
        if (!entry) {
            entry = {
                user: row,
                quiet: row.quiet_tz == null
                    ? rowToConfig(null)
                    : rowToConfig({ enabled: row.quiet_enabled, start_min: row.quiet_start, end_min: row.quiet_end, tz: row.quiet_tz }),
                periods: new Map(),
                lastSent: new Map(),
                zones: new Map(),
            };
            users.set(key, entry);
        }
        if (!entry.periods.has(row.digest_period)) entry.periods.set(row.digest_period, []);
        entry.periods.get(row.digest_period).push(row);
        entry.lastSent.set(row.digest_period, row.last_sent_at);
        if (!entry.zones.has(row.digest_period) && validTimeZone(row.digest_tz)) entry.zones.set(row.digest_period, row.digest_tz);
    }

    const markEmailed = db.prepare('UPDATE notifications SET is_emailed = 1 WHERE id = ? AND is_emailed = 0');
    const upsertRun = db.prepare(`
        INSERT INTO notification_digest_runs (user_id, period, last_sent_at)
        VALUES (?, ?, ?)
        ON CONFLICT (user_id, period) DO UPDATE SET last_sent_at = excluded.last_sent_at
    `);

    let sent = 0;
    let skipped = 0;
    for (const entry of users.values()) {
        const user = entry.user;
        try {
            // Quiet hours always win; critical items never reach this query.
            if (inQuiet(entry.quiet, nowMs)) { skipped++; continue; }
            // The same deliverability rules as the queue: a real address, not bouncing, verified.
            if (!user.email || user.email_bounced_at || !Number(user.email_verified)) { skipped++; continue; }

            for (const [period, items] of entry.periods) {
                try {
                    // Quiet hours saved off keep a zone nobody sees (/my shows the device's then): it only fills
                    // in for a digest chosen without one.
                    const quietZone = entry.user.quiet_tz == null ? null : entry.quiet.tz;
                    const zone = (entry.quiet.enabled && quietZone) || entry.zones.get(period) || quietZone || 'UTC';
                    if (!digestDue(period, entry.lastSent.get(period), nowMs, zone)) continue;
                    const cap = notificationService.emailCaps ? await notificationService.emailCaps(user.user_id) : null;
                    if (cap === 'user-cap' || cap === 'global-cap') { skipped++; continue; }
                    // Read again right before the send: a choice saved while this run mailed someone else holds
                    // this digest (an item left out stays for the next run, which lets it go or the queue sends it).
                    const now = new Map((await choicesNow.all(user.user_id)).map((p) => [p.category, p]));
                    let keep = items.filter((item) => {
                        const p = now.get(item.category);
                        return !!p && Number(p.enabled) === 1 && p.digest === period && !emailOff(p.email);
                    });
                    const account = await accountNow.get(user.user_id);
                    if (!account || !account.email || account.email_bounced_at || !Number(account.email_verified)) { skipped++; continue; }
                    const waiting = new Set((await waitingNow.all(user.user_id)).map((r) => String(r.id)));
                    keep = keep.filter((item) => waiting.has(String(item.id)));
                    if (!keep.length) { skipped++; continue; }
                    if (notificationService.inQuietHours && await notificationService.inQuietHours(user.user_id, nowMs)) { skipped++; continue; }
                    const before = entry.lastSent.get(period) ?? null;
                    const mine = stamp(nowMs);
                    if (!(await claim(user.user_id, period, before, mine))) { skipped++; continue; }   // another run has it
                    // The last read before the send, after quiet hours, the claim and the theme: a block either way made
                    // since an item was written, for every item in one query (one at a time missed a block made between
                    // two lookups). Those items are done with and stay in the bell; the digest is drawn again from the
                    // rest, list and total. Blocks that cannot be read hold the whole digest and put the claim back.
                    let stopped = [];
                    const lastCheck = notificationService.emailBlockedIds ? async () => {
                        const blocked = await notificationService.emailBlockedIds(keep);
                        stopped = keep.filter((item) => blocked.has(String(item.id)));
                        keep = keep.filter((item) => !blocked.has(String(item.id)));
                        return keep.length ? { items: keep.slice(0, LIST_LIMIT), total: keep.length } : null;
                    } : null;
                    let ok = false;
                    try {
                        ok = await emailService.sendDigestEmail({
                            to: account.email,
                            username: account.display_name || account.username,
                            userId: user.user_id,
                            period,
                            items: keep.slice(0, LIST_LIMIT),
                            total: keep.length,
                            lastCheck,
                        });
                    } finally {
                        if (!ok) await release(user.user_id, period, before, mine);
                    }
                    if (!ok) {
                        // Nothing went (every item blocked, held or a failed send): the blocked items are still done with.
                        for (const item of stopped) await markEmailed.run(item.id);
                        skipped++; continue;
                    }
                    await db.tx(async () => {
                        for (const item of [...keep, ...stopped]) await markEmailed.run(item.id);
                        await upsertRun.run(user.user_id, period, stamp(nowMs));
                    });
                    sent++;
                } catch (err) {
                    skipped++;
                    console.warn(`[Digest] ${period} for user ${user.user_id} failed:`, err.message);
                }
            }
        } catch (err) {
            skipped++;
            console.warn(`[Digest] user ${user.user_id} failed:`, err.message);
        }
    }
    if (sent) console.log(`[Digest] sent ${sent} digest(s), skipped ${skipped}`);
    return { sent, skipped };
}

module.exports = { runDigests, digestDue, DIGEST_PERIODS, parseStamp, stamp, LIST_LIMIT };
