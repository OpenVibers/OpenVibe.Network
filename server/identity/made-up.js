'use strict';
// A username Network made up (username_made_up, migrations 0195/0196) may be changed once within 30 days, through
// the ordinary rename (usernames.change: the old name stays reserved and keeps leading to its person). /my shows the
// offer as one line until the person changes the name or presses the line away.
const { brandLike } = require('./username-policy');

const DAYS = 30;
const NO_PASSWORD = '!provider';
const notNamed = new Set();
const CLOCK_SQL = 'floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint';

/** Pressed away: the line does not come back. → true when an open offer was closed. */
async function dismiss(db, userId) {
    const r = await db.prepare(`UPDATE username_made_up SET answered_at = ${CLOCK_SQL}
        WHERE user_id = ? AND answered_at IS NULL`).run(userId);
    return r.changes > 0;
}

/** Whether the one change is still open (not changed, not pressed away, within its 30 days). */
async function open(db, userId) {
    return !!await db.prepare(`SELECT 1 FROM username_made_up WHERE user_id = ? AND answered_at IS NULL AND offer_until > ${CLOCK_SQL}`).get(userId);
}

/** A name we made up (a dealt name kept at sign-up): its one change within 30 days, in the account's transaction. */
async function offer(db, userId) {
    await db.prepare(`INSERT INTO username_made_up (user_id, made_at, offer_until)
        VALUES (?, ${CLOCK_SQL}, ${CLOCK_SQL} + ?::bigint) ON CONFLICT (user_id) DO NOTHING`).run(userId, DAYS * 86400000);
}

/**
 * An account a provider sign-in named gets the same offer at its next visit to any site (every site's Frame asks
 * /api/auth/me), and one notice in the bell, because it may never open /my: one named after the provider before names
 * were read from the person's own (no password, a provider's or company's name like google3), and, since the owner's
 * yes on 12-31, one whose username was taken from the provider's profile when it was made and never changed
 * (provider-named.js). Nobody is renamed here. A row that exists already (offered, answered or expired) is never made
 * again. → true when the offer was made now.
 */
async function offerProviderNamed(db, user) {
    if (!user || user.password_hash !== NO_PASSWORD || user.is_anon || user.deleted_at || user.merged_into) return false;
    const name = String(user.username || '').toLowerCase();
    if (!name) return false;
    if (!brandLike(name)) {
        // Checked once a process per account and name: a no here cannot become a yes (the link's time is fixed, and a
        // changed name is never offered), so a frequent /api/auth/me costs no query after the first.
        const seen = user.id + ':' + name;
        if (notNamed.has(seen)) return false;
        if (!await require('./provider-named').named(db, user)) {
            if (notNamed.size >= 20000) notNamed.clear();
            notNamed.add(seen);
            return false;
        }
    }
    return db.tx(async () => {
        const made = await db.prepare(`INSERT INTO username_made_up (user_id, made_at, offer_until)
            VALUES (?, ${CLOCK_SQL}, ${CLOCK_SQL} + ?::bigint) ON CONFLICT (user_id) DO NOTHING`).run(user.id, DAYS * 86400000);
        if (made.changes !== 1) return false;
        const { NotificationService } = require('../notifications/notification-service');
        await new NotificationService(db).create({
            user_id: user.id, type: 'USERNAME_OFFER', category: 'system', service: 'network', priority: 'normal',
            title: 'Pick your own username',
            message: 'Your name here is ' + name + ', from your sign-in. You can change it once in the next ' + DAYS + ' days.',
            // The line on the account page, with its cards when names are dealt (public/js/my/made-up.js).
            url: 'https://openvibe.network/my#made-up',
        }, { securityNotice: true, noEmail: true });
        return true;
    });
}

module.exports = { DAYS, open, dismiss, offer, offerProviderNamed };
