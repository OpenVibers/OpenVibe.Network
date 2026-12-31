'use strict';
/**
 * Failed mail rings the bell (the owner, 12-31: 713 failures a day of one notice went unnoticed for weeks). Beside the
 * email queue's timer, a look at email_delivery_log for trouble nobody has named yet:
 *
 *   the line        more than LINE (20) emails failed within the last hour
 *   one notice      one email failed REPEAT (3) times or more in the last day, its first and last failure more than an
 *                   hour apart (the queue tries a failed send again every two minutes, so a short outage repeats too)
 *
 * Either one sends ONE notice a day (UTC) to the bell of the owner and the admins: how many failed, to how many
 * addresses, the provider's most frequent reason in its own words with every address taken out, and a link to the
 * admin page's Email part. Never by email (the notice is written as already emailed), never an address. The day is
 * taken by inserting its row into email_failure_notices in the transaction that writes the notices, so a restart or
 * a second process finds it taken and says nothing. An outage that ends within the hour under the line says nothing.
 */
const { operatorUserIds } = require('../operator/alerts');
const { refusalReason } = require('./email-service');

const LINE = 20;
const REPEAT = 3;
const HOUR_MS = 3600e3;
const DAY_MS = 24 * HOUR_MS;
const KEEP_DAYS = 30;

// Each row counts once: a send the provider accepted and later reported bounced, complained, failed or suppressed is a
// failure. A refused send failed when its row was written, a later report when Network received it. The admin page's
// Email numbers use the same two (server/admin/routes.js).
const FAILED = "(status = 'failed' OR COALESCE(outcome, '') IN ('bounced', 'complained', 'failed', 'suppressed'))";
const FAILED_AT = "(CASE WHEN status = 'failed' THEN created_at ELSE COALESCE(outcome_received_at, created_at) END)";

/** Milliseconds → the log's UTC text, 'YYYY-MM-DD HH:MM:SS' (what ov_now() writes). */
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const parse = (text) => Date.parse(String(text || '').replace(' ', 'T') + 'Z');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The provider's words for one failed row, as staff may read them: the row's own recipient taken out wherever it stands
 * as a word (an address typed as a username has no @), also written with %40 for its @, and its mailbox name alone
 * (a mail server's "550 5.1.1 nora... User unknown"; three characters or more, so an "a" or "jo" in the words stays),
 * then every address (refusalReason). null when there are none.
 */
function plainReason(raw, recipient) {
    let text = String(raw || '').trim();
    if (!text) return null;
    const who = String(recipient || '').trim();
    const mailbox = who.includes('@') ? who.slice(0, who.lastIndexOf('@')) : '';
    const forms = [who, who.replace(/@/g, '%40'), mailbox.length >= 3 ? mailbox : ''].filter(Boolean);
    for (const form of new Set(forms)) {
        text = text.replace(new RegExp(`(^|[^\\w.@+%-])${escape(form)}(?![\\w@+%-]|\\.\\w)`, 'gi'), '$1the address');
    }
    return refusalReason({ message: text });
}

/** The owner, OPERATOR_ALERT_SUBJECTS and every admin who can sign in: Network user ids, each once. */
async function staffIds(db, env) {
    const ids = new Set(await operatorUserIds(db, env));
    const admins = await db.prepare(`SELECT id FROM users WHERE role = 'admin' AND COALESCE(is_banned, 0) = 0
        AND COALESCE(is_anon, 0) = 0 AND deleted_at IS NULL AND merged_into IS NULL ORDER BY id`).all();
    for (const u of admins) ids.add(Number(u.id));
    return [...ids].sort((a, b) => a - b);
}

/** What the log says now: { trouble, failed, addresses, reason, hour, repeated } — trouble false says nothing. */
async function read(db, t) {
    const rows = await db.prepare(`SELECT recipient, notification_id, ${FAILED_AT} AS failed_at,
            CASE WHEN status = 'failed' THEN error_message ELSE outcome_reason END AS reason
          FROM email_delivery_log WHERE ${FAILED} AND ${FAILED_AT} >= ? AND ${FAILED_AT} <= ?
         ORDER BY failed_at DESC LIMIT 20000`).all(stamp(t - DAY_MS), stamp(t));
    const hour = rows.filter((r) => String(r.failed_at) >= stamp(t - HOUR_MS));
    const groups = new Map();
    // "One email again and again" is one notice tried again: only a row that names its notice says so. Three answers from
    // Help to one person are three emails; they count toward the hour's line and must not use up the day's notice.
    for (const r of rows) {
        if (!r.notification_id) continue;
        if (!groups.has(r.notification_id)) groups.set(r.notification_id, []);
        groups.get(r.notification_id).push(r);
    }
    const span = (g) => { const ts = g.map((r) => parse(r.failed_at)); return Math.max(...ts) - Math.min(...ts); };
    const repeated = [...groups.values()].filter((g) => g.length >= REPEAT && span(g) > HOUR_MS);
    const overLine = hour.length > LINE;
    const counted = overLine ? hour : repeated.flat();
    const reasons = new Map();
    for (const r of counted) {
        const words = plainReason(r.reason, r.recipient);
        if (words) reasons.set(words, (reasons.get(words) || 0) + 1);
    }
    const reason = [...reasons].sort((a, b) => b[1] - a[1])[0];
    return {
        trouble: overLine || repeated.length > 0, overLine,
        failed: counted.length, hour: hour.length, repeated: repeated.length,
        addresses: new Set(counted.map((r) => String(r.recipient || '').trim().toLowerCase())).size,
        reason: reason ? reason[0] : null,
    };
}

function words(found, url) {
    const to = `to ${plural(found.addresses, 'address', 'addresses')}`;
    const what = found.overLine
        ? `${found.failed} emails failed in the last hour, ${to}.`
        : `${found.repeated === 1 ? 'One email' : `${found.repeated} emails`} failed again and again for over an hour: ${plural(found.failed, 'failure', 'failures')} in the last day, ${to}.`;
    return [what, found.reason ? `The provider said: "${found.reason}".` : null,
        `See Admin, Email: ${url}. This notice comes at most once a day.`].filter(Boolean).join(' ');
}

/**
 * One watch. `notifications` is the NotificationService (its create, with noEmail); `now` is injected for tests.
 * check() → { trouble, noticed, day, sent } ; a pass still running when the next is due is not doubled.
 */
function createEmailWatch({ db, notifications, baseUrl = 'https://openvibe.network', env = process.env, now = () => Date.now() }) {
    const url = `${String(baseUrl).replace(/\/+$/, '')}/admin#email`;
    let running = null;

    async function once() {
        const t = now();
        const day = stamp(t).slice(0, 10);
        await db.prepare('DELETE FROM email_failure_notices WHERE day < ?').run(stamp(t - KEEP_DAYS * DAY_MS).slice(0, 10));
        const found = await read(db, t);
        if (!found.trouble) return { trouble: false, noticed: false, day, sent: 0 };
        const staff = await staffIds(db, env);
        if (!staff.length) return { trouble: true, noticed: false, day, sent: 0 };
        let sent = 0;
        const noticed = await db.tx(async () => {
            const took = await db.prepare('INSERT INTO email_failure_notices (day, failed, addresses) VALUES (?, ?, ?) ON CONFLICT (day) DO NOTHING')
                .run(day, found.failed, found.addresses);
            if (!took.changes) return false;
            for (const uid of staff) {
                // Read again right before each notice: an admin banned, demoted or deleted since the list above (or
                // while the notices before theirs were written) is told nothing.
                if (!(await staffIds(db, env)).includes(uid)) continue;
                const n = await notifications.create({
                    user_id: uid, type: 'OPERATOR_ALERT', category: 'admin', service: 'network', priority: 'high',
                    title: 'Emails are failing', message: words(found, url), url,
                }, { noEmail: true });
                if (n) sent++;
            }
            return true;
        });
        return { trouble: true, noticed, day, sent };
    }

    function check() {
        if (!running) running = once().finally(() => { running = null; });
        return running;
    }

    return { check };
}

module.exports = { createEmailWatch, plainReason, FAILED, FAILED_AT, LINE, REPEAT };
