/* openvibe.network/wallet: the Membership sheet (the owner's decision of 2026-12-07 §10, built 12-08).
 *
 * Both plans at the person's own price (Billing's price book: the price when you joined is the most you pay), what each
 * gives, paid in Vibes from this wallet. Join, change plan, or stop the renewal (the membership stays until its period
 * ends). Every word is set as text; nothing a server sends is put in as markup.
 */
(function (root) {
    'use strict';

    const W = root.OVWallet;
    if (!W) return;

    let sheet = null;
    let onDone = null;
    let onGetVibes = null;
    // One key for each plan until Billing answers: a join whose answer was lost (Network gives up after its timeout
    // while Billing still charges) is asked again with the same key, so Billing replays it instead of charging a
    // second month. A kept key is for asking the same thing again from the same membership state, and only that:
    //  - it is kept with the state it was made from (plan, status, period end, or none), and every read of the
    //    membership drops the keys made from another state: the lost join landed, or another tab changed it (a stop,
    //    a switch), so a press now is a new ask. Billing answers a known key with the membership as it is now and
    //    changes nothing, so an old key sent after a stop would never start the plan again;
    //  - any ask that is answered (a join, a switch, a stop) ends that account's keys;
    //  - they are kept for each account (the token's subject), so another account signed in never gets one.
    // And "Welcome" is said only when Billing's answer shows the plan on.
    const pending = new Map();
    // What the sheet shows now, and for whom: the account it was read for (a read across a switch of account is
    // dropped and read again, never shown), the membership state and each plan's offer (its price and Vibes). A press is an ask
    // for that account, from that state, at that price only. If the press is on another account's sheet, or the read
    // before the ask finds another state or another price (a lost join landed, another tab changed it, a promotion
    // ended), the sheet shows where it stands now and charges nothing: the person presses again on what they see.
    let shown = { who: null, state: null, offers: {} };

    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const dollars = (cents) => `$${(Number(cents) / 100).toFixed(2).replace(/\.00$/, '')}`;
    const day = (iso) => { try { return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); } catch { return String(iso).slice(0, 10); } };
    const key = () => `mbr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    /** The account signed in now (common.js: the token's subject; null for a guest). */
    const account = () => (typeof W.account === 'function' ? W.account() : null);
    /** The membership state a kept key belongs to. */
    const stateOf = (m) => (m ? `${m.plan}|${m.status}|${m.period_end}` : 'none');
    const isOn = (m, plan) => Boolean(m && m.plan === plan && m.status === 'active');
    /** A plan's offer as read: what Billing would debit for it (price and Vibes), or null if it is not offered. */
    const offerOf = (data, plan) => {
        const p = ((data && data.plans) || []).find((x) => x && x.plan === plan);
        return p ? `${Number(p.price_cents)}|${Number(p.vibes)}` : null;
    };
    /** Drop an account's kept keys made from another membership state than the one just read. */
    const reconcile = (who, state) => {
        const mine = pending.get(who);
        if (!mine) return;
        for (const plan of Object.keys(mine)) if (mine[plan].from !== state) delete mine[plan];
        if (!Object.keys(mine).length) pending.delete(who);
    };
    const keyFor = (who, plan, state) => {
        if (!pending.has(who)) pending.set(who, {});
        const mine = pending.get(who);
        if (!mine[plan] || mine[plan].from !== state) mine[plan] = { key: key(), from: state };
        return mine[plan].key;
    };

    function build() {
        if (sheet) return sheet;
        sheet = el('dialog', 'ovk-sheet w-sheet w-member-sheet');
        sheet.id = 'w-member-sheet';
        sheet.setAttribute('aria-labelledby', 'w-member-h');
        const head = el('div', 'ovk-sheet-head');
        head.appendChild(el('h2', null, 'Membership')).id = 'w-member-h';
        const close = el('button', 'ovk-icon-btn', '×');
        close.type = 'button'; close.id = 'w-member-close'; close.setAttribute('aria-label', 'Close'); close.title = 'Close';
        close.addEventListener('click', () => sheet.close());
        head.appendChild(close);
        const body = el('div', 'ovk-sheet-body');
        body.appendChild(el('p', 'w-sheet-lede', 'More room, more places, your look and AI every month. Paid in Vibes; the price when you join is the most you will pay.'));
        body.appendChild(el('div', 'w-member-now')).id = 'w-member-now';
        body.appendChild(el('div', 'w-plans')).id = 'w-plans';
        const state = el('p', 'w-sheet-note');
        state.id = 'w-member-state'; state.setAttribute('role', 'status'); state.setAttribute('aria-live', 'polite');
        body.appendChild(state);
        sheet.appendChild(head);
        sheet.appendChild(body);
        document.body.appendChild(sheet);
        return sheet;
    }

    function say(text) { const s = sheet.querySelector('#w-member-state'); if (s) s.textContent = text || ''; }

    /** Show what was read for the account `who` (null: not known to be the signed-in one, so no press is sent). */
    function render(data, who) {
        const now = sheet.querySelector('#w-member-now');
        const plans = sheet.querySelector('#w-plans');
        now.replaceChildren(); plans.replaceChildren();
        const m = data && data.membership;
        const offers = {};
        for (const p of (data && data.plans) || []) if (p && p.plan) offers[p.plan] = offerOf(data, p.plan);
        shown = { who, state: stateOf(m), offers };
        // Each button asks from this render, even pressed after the sheet was read again.
        const seen = shown;
        const credit = Number((data && data.credit_bits) || 0);
        if (m) {
            const line = el('p', 'w-member-line');
            line.appendChild(el('b', null, m.plan === 'pro' ? 'Pro' : 'Plus'));
            line.appendChild(document.createTextNode(m.status === 'cancelled' ? ` · ends ${day(m.period_end)}` : ` · renews ${day(m.period_end)}`));
            now.appendChild(line);
            if (m.status === 'active') {
                const stop = el('button', 'w-quiet', 'Stop renewing');
                stop.type = 'button';
                stop.addEventListener('click', () => act('/api/wallet/membership/cancel', {}, 'Stopped. Your membership stays until the end of this period.', seen.who));
                now.appendChild(stop);
            }
        }
        for (const p of (data && data.plans) || []) {
            const card = el('article', `w-plan${m && m.plan === p.plan ? ' is-mine' : ''}`);
            card.appendChild(el('h3', null, p.plan === 'pro' ? 'Pro' : 'Plus'));
            const price = el('p', 'w-plan-price');
            price.appendChild(el('b', null, dollars(p.price_cents)));
            price.appendChild(document.createTextNode(` a month · ${Number(p.vibes).toFixed(2).replace(/\.00$/, '')} Vibes`));
            card.appendChild(price);
            const list = el('ul', 'w-plan-perks');
            for (const perk of p.perks || []) list.appendChild(el('li', null, perk));
            card.appendChild(list);
            const cost = Math.round(Number(p.vibes) * 100);
            const mine = m && m.plan === p.plan && m.status === 'active';
            const go = el('button', `ovk-btn ${mine ? 'ovk-btn--quiet' : 'ovk-btn--primary'} w-sheet-go`, mine ? 'Your plan' : m ? `Switch to ${p.plan === 'pro' ? 'Pro' : 'Plus'}` : `Join ${p.plan === 'pro' ? 'Pro' : 'Plus'}`);
            go.type = 'button';
            go.disabled = Boolean(mine);
            if (!mine && credit < cost) {
                go.textContent = 'Add Vibes first';
                go.addEventListener('click', () => { sheet.close(); if (typeof onGetVibes === 'function') onGetVibes(); });
            } else if (!mine) {
                go.addEventListener('click', () => join(p.plan, seen));
            }
            card.appendChild(go);
            plans.appendChild(card);
        }
    }

    // What is said when the answer came for the account pressed on but the sheet now shows another one's.
    const MOVED = 'Done for the account you pressed on. You are signed in to another account now; this is its membership.';
    // The same for an ask that was refused or failed: what it said (a price, a balance) was that account's, so it is
    // not said on another account's sheet.
    const MOVED_FAILED = 'You are signed in to another account now; this is its membership. Open Membership on the account you pressed on to see how that ask went.';

    /**
     * An ask for the account `who` failed. If another account is signed in now, the failure's own words are that
     * account's (its price, its Vibes): they are dropped, the sheet shows the one signed in now, and true is returned.
     */
    async function failedFor(who) {
        if (account() === who) return false;
        await load();
        say(account() === who ? 'That did not go through. Try again in a moment.' : account() == null ? 'You are signed out.' : MOVED_FAILED);
        return true;
    }

    /** Empty the sheet: nothing of an account is left on it for whoever is signed in now. */
    function blank() {
        sheet.querySelector('#w-member-now').replaceChildren();
        sheet.querySelector('#w-plans').replaceChildren();
        shown = { who: null, state: null, offers: {} };
    }

    /**
     * The sheet shows another account's membership than the one signed in now (another tab signed in to another
     * account, or signed out): empty it at once, plan, renewal date, buttons and the last word said, so nothing of the
     * account it was read for is on screen while the one signed in now is read.
     */
    function forOther() {
        if (!sheet || shown.who === account()) return false;
        blank();
        say('');
        return true;
    }

    /**
     * Read and show the membership of the account signed in; its kept keys follow what was read. A read across a
     * switch of account (another tab signed in to another one while it was out) may be either account's, so it is never
     * shown: it is dropped and the membership is read again for the account signed in now.
     */
    async function load() {
        say('');
        for (let tries = 0; tries < 3; tries++) {
            const who = account();
            let data;
            try {
                data = await W.api('/api/wallet/membership');
            } catch (err) {
                if (account() !== who) continue;
                // Nothing read: the sheet keeps no other account's membership.
                if (shown.who !== who) blank();
                say(err && err.message ? err.message : 'Membership is not open yet.');
                return null;
            }
            if (account() !== who) continue;
            reconcile(who, stateOf(data && data.membership));
            render(data, who);
            return data;
        }
        // The account kept changing while it was read: show nobody's membership.
        blank();
        say('Your account changed while this was loading. Open Membership again.');
        return null;
    }

    function lock() {
        const were = [...sheet.querySelectorAll('button')].filter((b) => !b.disabled);
        for (const b of were) b.disabled = true;
        return were;
    }

    /**
     * An ask is over, however it ended: the sheet's own × (the one button no read draws again) is on, so the person
     * can always close the sheet. The plan buttons are left as the path that ended the ask set them.
     */
    function unlockClose() {
        const close = sheet && sheet.querySelector('#w-member-close');
        if (close) close.disabled = false;
    }

    /** A press on a sheet read for another account (or for none known): show the signed-in account's, send nothing. */
    async function another(were) {
        const data = await load();
        if (!data) for (const b of were) b.disabled = false;
        if (account() == null) say('You are signed out. Nothing was charged.');
        else if (data) say('You are signed in to another account now; this is its membership. Nothing was charged.');
    }

    /**
     * Join or switch to a plan, from what the sheet showed when it was pressed (`seen`). A press on a sheet read for
     * another account sends nothing. The membership is read first, so a key kept from a lost answer is sent again only
     * from the state it was made from; if the state or this plan's price moved, the sheet shows where it stands and
     * charges nothing. Success is said only when Billing's answer shows the plan on: a replayed key answers with the
     * membership as it is, even stopped.
     */
    async function join(plan, seen) {
        const who = account();
        const name = plan === 'pro' ? 'Pro' : 'Plus';
        const were = lock();
        say('One moment…');
        try {
            if (!seen || who == null || seen.who !== who) { await another(were); return; }
            const now = await W.api('/api/wallet/membership');
            const state = stateOf(now && now.membership);
            if (account() !== who) {
                // Another account was signed in while this read was out: the read was not for the token the ask
                // would carry. Show that account's membership and send nothing.
                await another(were);
                return;
            }
            const kept = pending.has(who) && pending.get(who)[plan];
            reconcile(who, state);
            if ((kept && kept.from !== state) || state !== seen.state || isOn(now && now.membership, plan)) {
                render(now, who);
                say(isOn(now && now.membership, plan)
                    ? `You are on ${name}. Nothing more was charged.`
                    : 'Your membership changed since you last asked; this is where it stands now. Nothing more was charged.');
                return;
            }
            const offer = offerOf(now, plan);
            if (offer == null || offer !== seen.offers[plan]) {
                // The price (or the Vibes it takes) is not the one the person pressed on: Billing debits today's price,
                // so show it and let them press again on it.
                render(now, who);
                const p = ((now && now.plans) || []).find((x) => x && x.plan === plan);
                say(p
                    ? `The price of ${name} changed to ${dollars(p.price_cents)} a month (${Number(p.vibes).toFixed(2).replace(/\.00$/, '')} Vibes). Nothing was charged; press again to join at this price.`
                    : `${name} is not offered just now. Nothing was charged.`);
                return;
            }
            // The price and Vibes the person pressed on (the same as read just now) go with the ask as the most it may
            // take: Billing prices the join again when it charges, and refuses it if that is more (a promotion ended
            // after this read), rather than debit more than the person approved.
            const approved = ((now && now.plans) || []).find((x) => x && x.plan === plan);
            const out = await W.api('/api/wallet/membership', {
                method: 'POST',
                body: { plan, idempotency_key: keyFor(who, plan, state), max_price_cents: Number(approved.price_cents), max_vibes: Number(approved.vibes) },
            });
            pending.delete(who);
            if (typeof onDone === 'function') onDone();
            const after = await load();
            if (account() !== who) { say(MOVED); return; }
            const m = (out && out.membership) || (after && after.membership);
            say(isOn(m, plan) ? `Welcome to ${name}.` : `${name} did not start: Billing had already answered that ask. Nothing more was charged; press again to join.`);
        } catch (err) {
            if (await failedFor(who)) return;
            // Joining is paused (Network sends no join to a Billing that does not hold it to the approved price): say why,
            // not the plain words every 5xx gets (common.js), so the person does not just press again.
            const paused = err && err.code === 'wallet.membership_join_closed' && err.body && err.body.detail;
            const message = paused || (err && err.message ? err.message : 'That did not go through. Nothing was charged.');
            // Refused (a price above the one approved): show the sheet as it is now, so a press is on today's price.
            if (err && err.status === 409) {
                await load();
                // Another account was signed in while that read was out: the sheet is its, and the refusal's price is not.
                if (await failedFor(who)) return;
            }
            say(message);
            for (const b of were) b.disabled = false;
        } finally {
            unlockClose();
        }
    }

    /** Stop the renewal of the membership shown, for the account it was read for (`owner`); another account's: nothing. */
    async function act(path, body, done, owner) {
        const who = account();
        const were = lock();
        say('One moment…');
        try {
            if (who == null || owner !== who) { await another(were); return; }
            await W.api(path, { method: 'POST', body });
            pending.delete(who);
            say(done);
            if (typeof onDone === 'function') onDone();
            await load();
            say(account() === who ? done : MOVED);
        } catch (err) {
            if (await failedFor(who)) return;
            say(err && err.message ? err.message : 'That did not go through. Nothing was charged.');
            for (const b of were) b.disabled = false;
        } finally {
            unlockClose();
        }
    }

    function open(options = {}) {
        build();
        onDone = options.onDone || null;
        onGetVibes = options.onGetVibes || null;
        // Opened again after another account was signed in: what it last showed is not shown while this one is read.
        forOther();
        if (!sheet.open) sheet.showModal();
        load();
    }

    // Another tab signs in to another account (or out) while the sheet is open: empty it and read the one signed in now.
    // A tab only learns of it from the storage event, or when the person comes back to it.
    function changed() { if (forOther() && sheet.open) load(); }
    if (typeof root.addEventListener === 'function') {
        root.addEventListener('storage', changed);
        root.addEventListener('focus', changed);
    }

    root.OVWalletMembership = { open, close() { if (sheet && sheet.open) sheet.close(); } };
}(window));
