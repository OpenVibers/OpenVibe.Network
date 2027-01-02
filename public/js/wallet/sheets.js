/* openvibe.network/wallet — the Add Vibes sheet, shared by /wallet and /pay/:id.
 *
 * Two tabs, one sheet: "With a card" is the existing packs flow (OpenVibe.Live's Buy Vibes window, which starts a
 * Billing intent and credits the Vibes here), and "With your Balance" buys Vibes from the person's Balance at the
 * same pack value rate, with the exact dollar cost shown before the confirm. No card form lives here; the card tab
 * hands off to the flow that already owns cards. Nothing spins: a static "Getting…" is the whole busy state.
 */
(function (root) {
    'use strict';

    const W = root.OVWallet;
    const M = root.OVWalletMoney;
    if (!W || !M) return;

    const LIVE_VIBES = 'https://openvibe.live/#vibes';
    let sheet = null;
    let ctx = null;
    // Each open (and each close from outside) counts: a rates read answered after a later one is dropped.
    let opens = 0;
    // One key for each account until a purchase under it is known to be made: every press sends it again, so a buy whose
    // answer was lost is replayed by Billing (or refused as key_reused for another amount), never bought twice. A
    // refusal does not end it: Billing refuses some asks (payments closed for another amount, switched off, an amount
    // too small) before it looks at the key, so a refusal never proves the lost buy was not made. Kept per account
    // (the token's subject), so another account signed in meanwhile neither gets nor drops it.
    const pending = new Map();
    // The key is also kept in this tab's sessionStorage under the account's subject, so a reload after a lost reply
    // sends the same key again. Memory stays the fallback when the storage can't be read or written (private mode).
    // A stored value Network would refuse (not 8-128 of its key letters) is never sent: a new key takes its place.
    // An account that is no JWT subject (the token itself) is kept in memory only: no token is written anywhere new.
    const STORE = 'ov_wallet_vibes_key:';
    const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
    const storable = (who) => who != null && who !== W.token();
    function keyFor(who) {
        let kept = null;
        if (storable(who)) { try { kept = root.sessionStorage.getItem(STORE + who); } catch { kept = null; } }
        if (!(typeof kept === 'string' && KEY_RE.test(kept))) kept = pending.get(who) || randomKey();
        pending.set(who, kept);
        if (storable(who)) { try { root.sessionStorage.setItem(STORE + who, kept); } catch { /* memory only */ } }
        return kept;
    }
    function dropKey(who, key) {
        if (pending.get(who) === key) pending.delete(who);
        if (!storable(who)) return;
        try { if (root.sessionStorage.getItem(STORE + who) === key) root.sessionStorage.removeItem(STORE + who); } catch { /* memory only */ }
    }

    function dollarsCents(cents) {
        const c = Math.max(0, Math.trunc(Number(cents) || 0));
        return `$${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}`;
    }

    // Billing not answering: the buy form stays closed and says so in plain words (never Billing's words typed here).
    // The Add Vibes sheet shows the shared notice's own words for it instead; these are for when that script is missing.
    const PLAIN = Object.freeze({ title: "Adding Vibes isn't open right now", message: 'Your Vibes still work for everything here. Try again later.' });

    /**
     * Whether Billing takes money now: null only when its answer says payments are open (Billing's `payments` in
     * /api/v1/rates, as Network relays it). Closed, Billing's own title and message (and its small print, `note`, when
     * it sends one); no answer or no words, PLAIN.
     */
    function closedWords(p) {
        if (p && p.open === true) return null;
        const title = p && typeof p.title === 'string' ? p.title.trim() : '';
        const message = p && typeof p.message === 'string' ? p.message.trim() : '';
        const note = p && typeof p.note === 'string' ? p.note.trim() : '';
        return title && message ? { title, message, ...(note ? { note } : {}) } : PLAIN;
    }
    const paymentsClosed = (rates) => closedWords(rates && rates.payments);

    // Billing's own refusal of a buy (409 billing.payments_closed): its word, kept for every money sheet on the page
    // until a rates read that went out after it answers. A page's rates are only as old as its load, so each sheet
    // reads them again when it opens (`payments`), and never shows the form on the strength of an older read.
    let refusal = null;
    let refusals = 0;
    function refuse(p) {
        refusal = closedWords(p) || PLAIN;
        refusals += 1;
        return refusal;
    }

    /**
     * Whether payments are open now, read fresh: { rates, words } (words null only when open). A read that fails is
     * closed, in plain words; a read that went out before a refusal leaves the refusal standing.
     */
    async function payments(fallback) {
        const seen = refusals;
        let fresh = null;
        try { fresh = await W.api('/api/wallet/rates'); } catch { fresh = null; }
        if (fresh && seen === refusals) refusal = null;
        const words = refusal || (fresh ? paymentsClosed(fresh) : PLAIN);
        return { rates: fresh || fallback || null, words };
    }

    function randomKey() {
        try { if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID(); } catch { /* older browser */ }
        return `wallet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    }

    function build() {
        if (sheet) return sheet;
        sheet = W.el('dialog', 'ovk-sheet w-sheet w-vibes-sheet');
        sheet.id = 'w-vibes-sheet';
        sheet.setAttribute('aria-labelledby', 'w-vibes-h');
        sheet.innerHTML = `
            <div class="ovk-sheet-head">
                <h2 id="w-vibes-h">Add Vibes</h2>
                <button type="button" class="ovk-icon-btn" data-close aria-label="Close" title="Close">×</button>
            </div>
            <div class="ovk-sheet-body">
                <p class="w-sheet-lede">For AI, tips, cheers, memberships and apps. Bought in whole Vibes, never earned.</p>
                <div class="w-tabs" role="tablist" aria-label="How to add Vibes">
                    <button type="button" role="tab" class="w-tab" id="w-tab-card" aria-selected="true" aria-controls="w-panel-card" tabindex="0">With a card</button>
                    <button type="button" role="tab" class="w-tab" id="w-tab-balance" aria-selected="false" aria-controls="w-panel-balance" tabindex="-1">With your Balance</button>
                </div>
                <section id="w-panel-card" role="tabpanel" aria-labelledby="w-tab-card">
                    <p class="w-sheet-note">Packs with a card are bought on <b>OpenVibe.Live</b>. Your Vibes land in this wallet, ready for any site.</p>
                    <div class="w-packs" id="w-packs"></div>
                    <a class="ovk-btn ovk-btn--primary w-sheet-go" id="w-card-go" href="${LIVE_VIBES}" target="_blank" rel="noopener">Open the packs</a>
                </section>
                <section id="w-panel-balance" role="tabpanel" aria-labelledby="w-tab-balance" hidden>
                    <label class="w-field" for="w-vibes-input"><span>Vibes</span>
                        <input id="w-vibes-input" type="number" inputmode="numeric" min="100" step="1" placeholder="1,000" autocomplete="off">
                    </label>
                    <p class="w-cost-line">Costs <b id="w-vibes-cost">—</b> from your Balance</p>
                    <p class="w-sheet-note" id="w-vibes-have"></p>
                    <button type="button" class="ovk-btn ovk-btn--primary w-sheet-go" id="w-vibes-buy" disabled>Add Vibes</button>
                    <p class="w-sheet-note" id="w-vibes-state" role="status" aria-live="polite"></p>
                </section>
                <section class="w-closed" id="w-closed" role="status" hidden>
                    <div id="w-closed-note" hidden></div>
                    <h3 class="w-closed-title" id="w-closed-title"></h3>
                    <p class="w-closed-message" id="w-closed-message"></p>
                    <button type="button" class="ovk-btn ovk-btn--primary w-sheet-go" id="w-closed-ok">Got it</button>
                </section>
                <button type="button" class="w-quiet w-sheet-cancel" data-close>Cancel</button>
            </div>`;
        document.body.appendChild(sheet);
        W.closeOnBackdrop(sheet);
        sheet.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => sheet.close()));

        const tabs = [sheet.querySelector('#w-tab-card'), sheet.querySelector('#w-tab-balance')];
        const panels = { card: sheet.querySelector('#w-panel-card'), balance: sheet.querySelector('#w-panel-balance') };
        function select(which) {
            for (const t of tabs) {
                const on = t.id === `w-tab-${which}`;
                t.setAttribute('aria-selected', String(on));
                t.tabIndex = on ? 0 : -1;
            }
            panels.card.hidden = which !== 'card';
            panels.balance.hidden = which !== 'balance';
            if (which === 'balance') setTimeout(() => sheet.querySelector('#w-vibes-input').focus(), 0);
        }
        tabs.forEach((t) => {
            t.addEventListener('click', () => select(t.id.replace('w-tab-', '')));
            t.addEventListener('keydown', (e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                const which = t.id === 'w-tab-card' ? 'balance' : 'card';
                select(which);
                tabs[which === 'card' ? 0 : 1].focus();
            });
        });

        sheet.querySelector('#w-closed-ok').addEventListener('click', () => sheet.close());
        // Closed, the focus goes back to the button that opened the sheet.
        sheet.addEventListener('close', () => {
            const back = ctx && ctx.opener;
            if (back && back.isConnected && typeof back.focus === 'function') back.focus();
        });
        sheet.querySelector('#w-vibes-input').addEventListener('input', preview);
        sheet.querySelector('#w-vibes-buy').addEventListener('click', buy);
        return sheet;
    }

    /**
     * While payments are closed, the network's one payments notice (openvibe-shared/ov-payments-note, Billing's words, or
     * its own when nobody could check) stands in place of the whole buy form, with one button. Without that script (it
     * did not load), Billing's two sentences, or PLAIN, as plain text.
     */
    function showClosed(words, withBalance) {
        const closed = !!words;
        const P = root.OVPayments;
        let note = null;
        // A notice that cannot be drawn is the plain sentences, never a sheet that does not open.
        if (closed && P && typeof P.note === 'function' && typeof P.closed === 'function') {
            try { note = P.note(P.closed(words === PLAIN ? null : { open: false, ...words }), { heading: 'h3' }); } catch { note = null; }
        }
        const slot = sheet.querySelector('#w-closed-note');
        slot.replaceChildren(...(note ? [note] : []));
        slot.hidden = !note;
        sheet.querySelector('#w-closed').hidden = !closed;
        sheet.querySelector('#w-closed').classList.toggle('is-note', !!note);
        sheet.querySelector('#w-closed-title').hidden = !!note;
        sheet.querySelector('#w-closed-message').hidden = !!note;
        sheet.querySelector('#w-closed-title').textContent = closed && !note ? words.title : '';
        sheet.querySelector('#w-closed-message').textContent = closed && !note ? words.message : '';
        sheet.querySelector('.w-sheet-lede').hidden = closed;
        sheet.querySelector('.w-sheet-cancel').hidden = closed;
        sheet.querySelector('.w-tabs').hidden = closed || withBalance === false;
        sheet.querySelector('#w-tab-balance').hidden = withBalance === false;
        sheet.querySelector('#w-panel-card').hidden = closed;
        sheet.querySelector('#w-panel-balance').hidden = true;
        if (ctx) ctx.closed = closed;
    }

    function cost() {
        const input = sheet.querySelector('#w-vibes-input');
        const n = M.whole(input.value);
        const rate = ctx && ctx.bitsPerUsd;
        if (!n || !rate) return null;
        const nano = M.priceNano(n, rate);
        return nano ? { vibes: n, nano } : null;
    }

    function preview() {
        const buyBtn = sheet.querySelector('#w-vibes-buy');
        const state = sheet.querySelector('#w-vibes-state');
        const costEl = sheet.querySelector('#w-vibes-cost');
        const have = sheet.querySelector('#w-vibes-have');
        const c = cost();
        if (!c) {
            costEl.textContent = '—';
            buyBtn.disabled = true;
            buyBtn.textContent = 'Add Vibes';
            have.textContent = ctx && ctx.balanceNano != null ? `You have ${M.money(ctx.balanceNano)} in Balance.` : '';
            return;
        }
        costEl.textContent = M.money(c.nano);
        buyBtn.textContent = `Get ${M.vibes(c.vibes)} Vibes`;
        const short = ctx.balanceNano != null && BigInt(ctx.balanceNano) < BigInt(c.nano);
        buyBtn.disabled = !!short || !ctx.canBuy || ctx.closed || state.dataset.busy === '1';
        buyBtn.title = short ? 'Not enough Balance' : '';
        if (ctx.balanceNano != null) have.textContent = short
            ? `You need ${M.money(BigInt(c.nano) - BigInt(ctx.balanceNano))} more Balance.`
            : `You have ${M.money(ctx.balanceNano)} in Balance.`;
        else have.textContent = '';
    }

    /** Billing answered this ask with a refusal of its own (not a limit, not an outage): nothing was bought by it. */
    const known = (status) => (status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 408 && status !== 429);

    async function buy() {
        const c = cost();
        const state = sheet.querySelector('#w-vibes-state');
        const buyBtn = sheet.querySelector('#w-vibes-buy');
        if (!c || buyBtn.disabled) return;
        const mine = ctx;
        state.dataset.busy = '1';
        state.textContent = 'Getting…';
        buyBtn.disabled = true;
        // The account's key goes again until a purchase under it is known to be made, whatever the amount now: Billing
        // replays the one it made (and refuses another amount under it), so a retry never buys twice.
        const who = W.account();
        const key = keyFor(who);
        const made = () => dropKey(who, key);
        const here = () => ctx === mine && sheet.open;
        try {
            const out = await W.api('/api/wallet/vibes/from-balance', { method: 'POST', body: { vibes: c.vibes, idempotency_key: key } });
            // Billing replayed a purchase made earlier under this key (replay: true) and bought nothing now. The key
            // outlives a reload, so the person may have seen that purchase made and meant a new one: it is said as the
            // earlier purchase, never as Vibes added now; the key is dropped, so the next press buys.
            const replayed = !!(out && out.replay === true);
            made();
            if (here()) {
                const credit = out && Number.isFinite(Number(out.vibes_credit)) ? Number(out.vibes_credit) : null;
                if (credit != null) mine.balanceNano = null;
                state.textContent = replayed ? 'Your last purchase went through. Your Vibes are up to date.'
                    : `${M.vibes(c.vibes)} Vibes added to your wallet.`;
            }
            if (typeof mine.onDone === 'function') {
                try { await mine.onDone(out); } catch { /* the next visit to the sheet still shows the new number */ }
            }
            if (here()) sheet.querySelector('#w-vibes-input').value = '';
        } catch (e) {
            const code = e.body && e.body.code;
            // Billing closed payments since the sheet opened: nothing was charged, and its words take the form's place,
            // here and on every later open until a fresh read says open.
            if (e.status === 409 && code === 'billing.payments_closed') {
                const words = refuse(e.body.details && e.body.details.payments);
                // The sheet open now (this open or a later one) is closed by it too.
                if (sheet.open && ctx) showClosed(words, ctx.withBalance);
                return;
            }
            // The purchase under this key was made already (its answer was lost): nothing more was bought.
            if (e.status === 409 && code === 'billing.idempotency_key_reused') {
                made();
                if (here()) state.textContent = 'Your last purchase went through. Your Vibes are up to date.';
                if (typeof mine.onDone === 'function') { try { await mine.onDone(null); } catch { /* read again next visit */ } }
                return;
            }
            if (!here()) return;
            state.textContent = e.status === 402 ? 'Not enough Balance for that many Vibes.'
                : e.status === 404 ? 'Getting Vibes with Balance is not open yet.'
                    : e.status === 422 ? 'That amount is not offered right now.'
                        : known(e.status) ? 'The Vibes could not be added. Try again in a moment.'
                            : "We couldn't confirm that purchase. Try again: it won't be bought twice.";
        } finally {
            // The one purchase in flight is over: the sheet (this open or a later one) can buy again.
            state.dataset.busy = '0';
            buyBtn.disabled = false;
            preview();
        }
    }

    function renderPacks(rates) {
        const box = sheet.querySelector('#w-packs');
        box.replaceChildren();
        const packs = rates && Array.isArray(rates.packages) ? rates.packages : [];
        for (const p of packs) {
            const a = W.el('a', 'w-pack');
            a.href = LIVE_VIBES;
            a.target = '_blank';
            a.rel = 'noopener';
            a.append(W.el('b', null, `${M.vibesAt(p.bits, ctx && ctx.scale)} Vibes`), W.el('small', null, dollarsCents(p.price_cents)));
            box.appendChild(a);
        }
        const min = rates && rates.min_purchase_bits;
        const input = sheet.querySelector('#w-vibes-input');
        if (min) input.min = String(min);
        if (min) input.placeholder = M.vibes(min);
    }

    /**
     * Open the sheet, once payments are read again (the page's rates are as old as its load).
     *   { rates, bitsPerUsd, balanceNano, canBuy, scale, withBalance, onDone(result), onAddMoney(), still() }
     * `still()` false when the read answers (another account signed in, say): the sheet does not open.
     */
    async function open(options = {}) {
        build();
        const opener = document.activeElement;
        const mine = ++opens;
        const check = await payments(options.rates || null);
        if (mine !== opens) return;
        if (typeof options.still === 'function' && !options.still()) return;
        const rates = check.rates;
        ctx = {
            bitsPerUsd: Number(options.bitsPerUsd || (rates && rates.bits_per_usd) || 100),
            balanceNano: options.balanceNano == null ? null : String(options.balanceNano),
            canBuy: options.canBuy !== false,
            onDone: options.onDone,
            onAddMoney: options.onAddMoney,
            scale: options.scale === 2 ? 2 : 0,
            withBalance: options.withBalance,
            opener,
            closed: false,
        };
        const closed = check.words;
        sheet.querySelector('.w-sheet-lede').textContent = ctx.scale === 2
            ? 'Credit for OpenVibe\'s goods and services: 1.00 Vibes is $1.00 of credit, spent on AI, tips, cheers, memberships and apps. Not a bank account, and Vibes you buy can\'t be withdrawn.'
            // Vibes v2 (12-11): whole Vibes, 100 of them a dollar of credit, never expiring.
            : 'Your credit balance on OpenVibe: 100 Vibes is $1 of credit, spent on AI, tips, cheers, memberships and apps. Vibes never expire. Not a bank account, and Vibes you buy can\'t be withdrawn.';
        renderPacks(rates);
        const costEl = sheet.querySelector('#w-vibes-cost');
        const state = sheet.querySelector('#w-vibes-state');
        costEl.textContent = '—';
        state.textContent = options.canBuy === false ? 'Getting Vibes with Balance is not open yet.' : '';
        sheet.querySelector('#w-vibes-input').value = '';
        // One currency (D13): with no Balance, Vibes come with a card only, and the sheet says what a Vibe is.
        showClosed(closed, options.withBalance);
        preview();
        // The first tab is the card flow, as in the design; the balance tab keeps the exact price live once chosen.
        if (!closed) sheet.querySelector('#w-tab-card').click();
        if (!sheet.open) sheet.showModal();
        if (closed) setTimeout(() => sheet.querySelector('#w-closed-ok').focus(), 0);
    }

    root.OVWalletSheets = {
        openVibes: open, paymentsClosed, closedWords, payments, refuse,
        // Closed from outside (another account signed in): an open still reading the rates does not open either.
        close() { opens += 1; if (sheet && sheet.open) sheet.close(); },
    };
}(window));
