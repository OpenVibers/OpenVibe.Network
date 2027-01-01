/* openvibe.network/wallet — the one wallet (MONEY.md, D12).
 *
 * Three cards — Balance (nano-USD, dollars), Vibes (whole numbers) and OpenCoins — then the person's projects and
 * one activity list over both currencies. Every amount comes from Network's /api/wallet (which forwards the person's
 * token to Billing) as an integer; this file only formats it. No spinner: loading is a written word.
 */
(function () {
    'use strict';

    const W = window.OVWallet;
    const M = window.OVWalletMoney;
    const S = window.OVWalletSheets;
    if (!W || !M) return;

    const GLYPH = {
        vibes: 'M64 43Q37 44 19 62Q1 80 0 107V427Q1 454 19 472Q37 490 64 491H448Q475 490 493 472Q511 454 512 427V203Q511 176 493 158Q475 140 448 139H80Q65 138 64 123Q65 108 80 107H448Q462 107 471 98Q480 89 480 75Q480 61 471 52Q462 43 448 43H64ZM416 283Q430 283 439 292Q448 301 448 315Q448 329 439 338Q430 347 416 347Q402 347 393 338Q384 329 384 315Q384 301 393 292Q402 283 416 283Z',
        coins: 'M512 91Q511 118 474 139Q428 164 351 170Q346 167 340 165Q279 140 192 139Q180 139 168 140L166 139Q129 118 128 91Q130 57 184 34Q238 12 320 11Q402 12 456 34Q510 57 512 91ZM161 172Q176 171 192 171Q239 171 278 180Q318 188 345 202Q383 223 384 251Q384 257 382 263Q374 283 347 298Q347 298 347 298Q347 298 347 298Q347 298 347 298Q347 298 347 298Q346 299 346 299Q346 299 346 299Q319 314 279 322Q240 331 192 331Q100 330 44 302Q41 300 38 299Q1 278 0 251Q1 224 36 204Q71 184 128 176Q144 173 161 172ZM416 251Q414 218 392 198Q435 191 468 177Q493 167 512 152V187Q511 217 468 238Q446 249 416 256Q416 256 416 256Q416 254 416 251ZM384 347Q383 374 346 395Q344 396 342 397Q341 397 340 398Q284 426 192 427Q144 427 105 418Q65 410 38 395Q1 374 0 347V312Q19 327 44 337Q105 362 192 363Q279 362 340 337Q352 332 363 326Q372 321 380 315Q381 314 383 313Q383 312 384 312V315V321V347ZM416 347V315V347V315V289Q445 283 468 273Q493 263 512 248V283Q512 299 497 314Q471 339 416 352Q416 350 416 347ZM192 459Q279 458 340 433Q365 423 384 408V443Q382 477 328 500Q274 522 192 523Q110 522 56 500Q2 477 0 443V408Q19 423 44 433Q105 458 192 459Z',
    };

    const $ = (id) => document.getElementById(id);
    let DATA = null;
    // The account DATA was read for (W.account(): the token's subject). The page shows one account's money only: when
    // another is signed in (another tab), DATA and everything drawn from it go before that account's is read. A read that
    // failed keeps the account it was for (the page shows its error), so another account signed in later is read too.
    // undefined: nothing read or tried yet; NOBODY: the page stands for no account, so any account signed in is read.
    let dataWho;
    const NOBODY = Symbol('nobody');
    let filter = 'all';
    let transfer = { project: null, fixed: false };
    // Move money's key for each account and project, kept until a move under it is known to be made: closing and opening
    // the dialog again, or another amount, sends the same key, so a retry after an answer that never came moves once.
    const transferKeys = new Map();
    // The key is also kept in localStorage under the account's subject and the project, so a retry after a reload, or
    // from a second tab, sends the same key again. Memory stays the fallback when the storage can't be read or written.
    // A stored value Network would refuse (not 8-128 of its key letters) is never sent: a new key takes its place. An
    // account that is no JWT subject (the token itself) is kept in memory only: no token is written anywhere new.
    const TRANSFER_STORE = 'ov_wallet_transfer_key:';
    const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
    const storable = (who) => who != null && who !== W.token();
    const storeName = (who, projectId) => `${TRANSFER_STORE}${who}:${projectId}`;
    function transferKey(who, projectId) {
        const slot = `${who}\n${projectId}`;
        let kept = null;
        if (storable(who)) { try { kept = window.localStorage.getItem(storeName(who, projectId)); } catch { kept = null; } }
        if (!(typeof kept === 'string' && KEY_RE.test(kept))) kept = transferKeys.get(slot) || randomKey();
        transferKeys.set(slot, kept);
        if (storable(who)) { try { window.localStorage.setItem(storeName(who, projectId), kept); } catch { /* memory only */ } }
        return kept;
    }
    function dropTransferKey(who, projectId, key) {
        const slot = `${who}\n${projectId}`;
        if (transferKeys.get(slot) === key) transferKeys.delete(slot);
        if (!storable(who)) return;
        try { if (window.localStorage.getItem(storeName(who, projectId)) === key) window.localStorage.removeItem(storeName(who, projectId)); } catch { /* memory only */ }
    }

    function randomKey() {
        try { if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID(); } catch { /* older browser */ }
        return `wallet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    }

    function banner(text, retry) {
        const b = $('w-banner');
        b.replaceChildren();
        if (!text) { b.hidden = true; return; }
        b.hidden = false;
        b.append(document.createTextNode(text));
        if (retry) {
            const btn = W.el('button', 'w-linkish', 'Try again');
            btn.type = 'button';
            btn.addEventListener('click', () => load());
            b.append(document.createTextNode(' '), btn);
        }
    }

    function note(id, text, tone) {
        const n = $(id);
        if (!text) { n.hidden = true; n.textContent = ''; n.className = 'w-note'; return; }
        n.hidden = false;
        n.textContent = text;
        n.className = `w-note${tone ? ` is-${tone}` : ''}`;
    }

    /** The projects list in the shared shape (Balance's answer may not be open yet). */
    function projects() {
        return DATA && Array.isArray(DATA.projects) ? DATA.projects : [];
    }

    function balanceOpen() { return !!(DATA && DATA.state && DATA.state.balance === 'open' && DATA.balance); }

    /** Vibes' scale: 2 at par (one currency, from 2026-12-11), 0 before. */
    function scale() { return DATA && DATA.vibes && DATA.vibes.scale === 2 ? 2 : 0; }

    /**
     * One currency (D13): while Balance is not open, the wallet has one money card, Vibes, and no Balance card,
     * project Balances or Balance wording. When Balance opens before Billing joins the two, both cards show.
     */
    // D13 (the owner 12-04; 12-09: "account balance is called vibes basically, they're the same"): one money card, your
    // Vibes. Since Billing #409 a running call is held from your Vibes; the nano-USD Balance is only that float, never a
    // second pot to show, so the wallet is one currency whether or not pay-as-you-go is open.
    function oneCurrency() { return true; }
    /** Nano-USD as Vibes at the wallet's scale: at par (1.00 Vibes = $1) "0.000104"; in whole Vibes (Vibes v2, 100 = $1)
     *  a Vibe is a cent, 10,000,000 nano-USD: "0.0104". */
    const nanoAsVibes = (nano) => {
        if (scale() === 2) return String(M.money(nano)).replace('$', '');
        let n = 0;
        try { n = Number(BigInt(String(nano || '0'))) / 1e7; } catch { n = 0; }
        return n.toLocaleString('en-US', { maximumFractionDigits: n < 1 ? 4 : 2 });
    };

    function vibesCount() {
        return DATA && DATA.vibes && Number.isFinite(Number(DATA.vibes.credit)) ? Number(DATA.vibes.credit) : 0;
    }

    function renderCards() {
        const personal = DATA && DATA.balance && DATA.balance.personal ? DATA.balance.personal : null;
        $('w-balance-amount').textContent = personal ? M.money(personal.balance_nano_usd) : (DATA && DATA.state.balance === 'closed' ? M.money(0) : '—');
        if (DATA && DATA.state.balance === 'closed') {
            note('w-balance-note', "Balance isn't open yet. When it is, Add money puts dollars here for the AI API and the pro tools.", 'quiet');
        } else if (DATA && DATA.state.balance === 'unavailable') {
            note('w-balance-note', "Your Balance couldn't load.", 'warn');
        } else if (personal && BigInt(String(personal.held_nano_usd || '0')) > 0n) {
            note('w-balance-note', `${M.money(personal.held_nano_usd)} is held for work that is running now.`, 'quiet');
        } else {
            note('w-balance-note', '');
        }

        $('w-vibes-amount').textContent = DATA && DATA.state.vibes === 'open' ? M.vibesAt(vibesCount(), scale()) : (DATA && DATA.state.vibes === 'closed' ? M.vibesAt(0, scale()) : '—');
        // What the number is worth and what it is for, in credit words (the owner, 12-11: Vibes are a credit balance for
        // OpenVibe's goods and services, not money in a bank).
        const perUsd = DATA && DATA.vibes ? Number(DATA.vibes.bits_per_usd) : 0;
        $('w-vibes-line').textContent = DATA && DATA.state.vibes === 'open' && perUsd > 0
            ? `${M.money(String(Math.round(vibesCount() * 1e9 / perUsd)))} of credit. Spend it on AI, desktops, items, tips and memberships.`
            : "Credit for OpenVibe's goods and services";
        note('w-vibes-note', DATA && DATA.state.vibes === 'not_authoritative' ? "Vibes aren't in this wallet until Billing takes them over." :
            DATA && DATA.state.vibes === 'busy' ? 'Busy for a moment: your Vibes show again in a minute.' :
            DATA && DATA.state.vibes === 'unavailable' ? "Your Vibes couldn't load." :
                DATA && !vibesOpen() ? (oneCurrency() ? "Vibes aren't open yet. When they are, Add Vibes buys them." : "Vibes aren't open yet. When they are, Add Vibes buys them, or moves dollars from your Balance.") : '', 'quiet');
        const one = oneCurrency();
        const heldNano = personal ? String(personal.held_nano_usd || '0') : '0';
        if (one && DATA && DATA.state.vibes === 'open' && /^[1-9][0-9]*$/.test(heldNano)) {
            note('w-vibes-note', `${nanoAsVibes(heldNano)} Vibes are held for AI and other work running now; what it does not cost comes back.`, 'quiet');
        }
        document.querySelector('.w-card--balance').hidden = one;
        const balanceChip = document.querySelector('.w-chip[data-filter="balance"]');
        if (balanceChip) balanceChip.hidden = one;
        $('w-projects-sec').hidden = one;
        $('w-cards').classList.toggle('is-one', one);
        $('w-activity-sub').textContent = one ? 'Every movement in your Vibes.' : 'Every movement in your Balance and Vibes.';

        $('w-coins-amount').textContent = DATA ? M.vibes(DATA.opencoins) : '—';
    }

    /** Vibes can be had when they are open (buy) or when Balance is (move dollars into Vibes). */
    function vibesOpen() { return !!(DATA && DATA.state && (DATA.state.vibes === 'open' || balanceOpen())); }

    // A primary button promises the action works. While a currency is not open, its button is a quiet "Opening soon"
    // that cannot be pressed, and the card's note says why; once it opens, the button is the primary action again.
    function setAction(id, open, label, closedTitle, failed = false) {
        const btn = $(id);
        // A read that failed or was refused for a moment (unavailable, busy) is not a closed currency: the button keeps
        // its words, waits, and says why (UI note #280: a rate limit read as "Opening soon").
        if (failed && !open) {
            btn.disabled = true;
            btn.textContent = label;
            btn.classList.add('ovk-btn--primary');
            btn.classList.remove('ovk-btn--quiet');
            btn.title = 'Your Vibes could not load just now. Try again in a moment.';
            return;
        }
        const closed = DATA && DATA.state && !open;
        btn.disabled = !open;
        btn.textContent = closed ? 'Opening soon' : label;
        btn.classList.toggle('ovk-btn--primary', !closed);
        btn.classList.toggle('ovk-btn--quiet', closed);
        btn.title = closed ? closedTitle : '';
    }
    function renderActions() {
        setAction('w-add-money', balanceOpen(), 'Add money', "Balance isn't open yet");
        const move = $('w-move');
        move.disabled = !balanceOpen();
        move.title = balanceOpen() ? '' : "Balance isn't open yet";
        setAction('w-get-vibes', vibesOpen(), 'Add Vibes', "Vibes aren't open yet", !!(DATA && DATA.state && ['unavailable', 'busy'].includes(DATA.state.vibes)));
    }

    function renderProjects() {
        const list = $('w-projects');
        list.replaceChildren();
        const rows = projects();
        $('w-projects-empty').hidden = rows.length > 0;
        for (const p of rows) {
            const li = W.el('li', 'w-project');
            const main = W.el('div', 'w-project-main');
            const a = W.el('a', 'w-project-link');
            a.href = p.url;
            a.target = '_blank';
            a.rel = 'noopener';
            a.title = `${p.name || 'Project'} on openvibe.services`;
            a.append(W.el('b', null, p.name || 'Project'), Object.assign(W.el('span', 'w-project-ext'), { innerHTML: '<i data-ov-icon="open" aria-hidden="true"></i>' }));
            main.appendChild(a);
            let held = 0n;
            try { held = BigInt(String(p.held_nano_usd || '0')); } catch { held = 0n; }
            if (held > 0n) main.appendChild(W.el('span', 'w-project-sub', `Available ${M.money(p.available_nano_usd)}`));
            const side = W.el('div', 'w-project-side');
            side.appendChild(W.el('span', 'w-project-bal', M.money(p.balance_nano_usd)));
            const add = W.el('button', 'ovk-btn ovk-btn--quiet ovk-btn--small', 'Add');
            add.type = 'button';
            add.disabled = !balanceOpen();
            add.title = balanceOpen() ? `Move money from your Balance to ${p.name || 'this project'}` : 'Your Balance is not open yet';
            add.addEventListener('click', () => openTransfer(p.id));
            side.appendChild(add);
            li.append(main, side);
            list.appendChild(li);
        }
    }

    function activityParts(row) {
        const parts = Array.isArray(row.parts) && row.parts.length ? row.parts : (row.kind ? [{ kind: row.kind, amount: row.amount }] : []);
        // One currency: a move between your Vibes and the float a call is held from (held, back) is one movement of
        // Vibes, so its float half is not drawn twice.
        if (oneCurrency() && parts.some((p) => p.kind === 'vibes') && parts.some((p) => p.kind === 'balance')) return parts.filter((p) => p.kind === 'vibes');
        return parts;
    }

    function activityRow(row) {
        const li = W.el('li', 'w-act');
        const parts = activityParts(row);
        const kinds = parts.map((p) => p.kind);
        li.dataset.kinds = kinds.join(' ');
        const t = W.when(row.at);
        const date = W.el('time', 'w-act-date', t.date);
        date.dateTime = String(row.at || '');
        if (t.time) date.title = t.time;
        const main = W.el('div', 'w-act-main');
        // The reason is a sentence from billing.money-reason@1; when it names a thing with a page, the
        // sentence is the link to it. The raw ledger key is never drawn.
        const label = String(row.label || 'Activity');
        const url = row.subject && row.subject.url;
        if (url && /^https:\/\//.test(url)) {
            const a = W.el('a', 'w-act-label', label);
            a.href = url; a.target = '_blank'; a.rel = 'noopener';
            main.appendChild(a);
        } else main.appendChild(W.el('b', 'w-act-label', label));
        const kindNames = oneCurrency() ? ['Vibes'] : [...new Set(kinds.map((k) => (k === 'vibes' ? 'Vibes' : 'Balance')))];
        const kindName = kindNames.join(' · ');
        main.appendChild(W.el('span', 'w-act-detail', row.detail ? `${kindName} · ${row.detail}` : kindName));
        const amt = W.el('span', `w-act-amt${parts.length > 1 ? ' w-act-amt--stack' : ''}`);
        for (const part of parts) {
            const money = part.kind === 'balance' ? M.signedMoney(part.amount) : null;
            const signed = part.kind === 'balance'
                ? (oneCurrency() ? { sign: money.sign, text: money.text.replace('$', '') } : money)
                : { sign: Number(part.amount) < 0 ? '−' : '+', text: M.vibesAt(Math.abs(Number(part.amount)), scale()) };
            const line = W.el('span', `w-act-part ${signed.sign === '+' ? 'is-pos' : 'is-neg'}`);
            line.append(document.createTextNode(`${signed.sign}${signed.text}`));
            // A space between the amount and its unit (12-12, Codex's phone walk, UI note 578: '+1,000,000Vibes').
            if (part.kind === 'vibes' || oneCurrency()) line.append(document.createTextNode(' '), W.el('small', null, 'Vibes'));
            amt.appendChild(line);
        }
        li.append(date, main, amt);
        return li;
    }

    function renderActivity() {
        const list = $('w-activity');
        list.replaceChildren();
        const rows = DATA && Array.isArray(DATA.activity) ? DATA.activity : [];
        for (const row of rows) list.appendChild(activityRow(row));
        applyFilter();
    }

    function applyFilter() {
        const rows = DATA && Array.isArray(DATA.activity) ? DATA.activity : [];
        const items = $('w-activity').children;
        let shown = 0;
        for (const li of items) {
            const ok = filter === 'all' || String(li.dataset.kinds || '').split(' ').includes(filter);
            li.hidden = !ok;
            if (ok) shown++;
        }
        const empty = $('w-activity-empty');
        const total = rows.length;
        // Billing's history could not be read: that is not the empty list of someone with no activity.
        const unread = !!(DATA && DATA.state && DATA.state.activity === 'unavailable');
        empty.hidden = total > 0;
        if (total === 0 && unread) empty.textContent = "Your activity couldn't load right now.";
        else if (total === 0) empty.textContent = (oneCurrency() ? 'No activity yet. Add Vibes and it will show here.' : 'No activity yet. Add money or add Vibes and it will show here.');
        else if (shown === 0) { empty.hidden = false; empty.textContent = filter === 'balance' ? 'No Balance activity yet.' : 'No Vibes activity yet.'; }
        for (const chip of document.querySelectorAll('.w-chip')) chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter));
    }

    function fillGlyphs() {
        for (const el of document.querySelectorAll('[data-glyph]')) {
            const d = GLYPH[el.getAttribute('data-glyph')];
            if (!d) continue;
            el.replaceChildren(W.icon(d, 22));
        }
    }

    // ── Move money ───────────────────────────────────────────
    function transferAvailable() {
        const p = DATA && DATA.balance && DATA.balance.personal;
        return p ? BigInt(String(p.available_nano_usd || '0')) : 0n;
    }

    function openTransfer(projectId) {
        const dialog = $('w-transfer-dialog');
        transfer = { project: projectId || '', fixed: !!projectId };
        const select = $('w-transfer-project');
        select.replaceChildren();
        for (const p of projects()) {
            const o = document.createElement('option');
            o.value = p.id;
            o.textContent = p.name || p.id;
            select.appendChild(o);
        }
        select.value = projectId || (projects()[0] && projects()[0].id) || '';
        $('w-transfer-project-field').hidden = !!projectId;
        $('w-transfer-lede').textContent = projectId
            ? `Move money from your Balance into ${(projects().find((p) => p.id === projectId) || {}).name || 'this project'}.`
            : "Move money from your Balance into a project's Balance.";
        $('w-transfer-have').textContent = M.money(transferAvailable());
        $('w-transfer-amount').value = '';
        $('w-transfer-go').textContent = 'Move money';
        $('w-transfer-go').disabled = true;
        const state = $('w-transfer-state');
        state.textContent = balanceOpen() ? '' : 'Your Balance is not open yet.';
        if (!dialog.open) dialog.showModal();
        setTimeout(() => $('w-transfer-amount').focus(), 0);
    }

    function updateTransfer() {
        const nano = M.dollarsToNano($('w-transfer-amount').value);
        const go = $('w-transfer-go');
        if (!nano || BigInt(nano) <= 0n) { go.disabled = true; go.textContent = 'Move money'; return; }
        const available = transferAvailable();
        const over = BigInt(nano) > available;
        go.disabled = over || !balanceOpen();
        go.textContent = over ? 'Not enough Balance' : `Move ${M.money(nano)}`;
        $('w-transfer-state').textContent = over ? `You have ${M.money(available)} available.` : '';
    }

    async function submitTransfer() {
        const nano = M.dollarsToNano($('w-transfer-amount').value);
        const projectId = transfer.fixed ? transfer.project : $('w-transfer-project').value;
        if (!nano || !projectId) return;
        const go = $('w-transfer-go');
        const state = $('w-transfer-state');
        go.disabled = true;
        state.textContent = 'Moving…';
        const who = W.account();
        const key = transferKey(who, projectId);
        const made = () => dropTransferKey(who, projectId, key);
        const name = () => (projects().find((p) => p.id === projectId) || {}).name || 'the project';
        try {
            const out = await W.api('/api/wallet/transfers', { method: 'POST', body: { to_project_id: projectId, amount_nano_usd: nano, idempotency_key: key } });
            // Billing replayed a move made earlier under this key (replay: true) and moved nothing now. The key outlives a
            // reload and is shared with other tabs, so the person may have seen that move made and meant a new one: it is
            // said as the earlier move, never as money moved now; the key is dropped, so the next press moves.
            const replayed = !!(out && out.replay === true);
            made();
            $('w-transfer-dialog').close();
            const to = name();
            await load();
            // The move and its project are the account's that made it: not said on another account's page.
            if (W.account() === who) banner(replayed ? `Your last move to ${to} went through.` : `Moved ${M.money(nano)} to ${to}.`);
        } catch (e) {
            // A move under this key was made already (its answer was lost), so this one was not: nothing moved twice.
            if (e.status === 409 && ((e.body && e.body.code) || e.code) === 'billing.idempotency_key_reused') {
                made();
                $('w-transfer-dialog').close();
                const to = name();
                await load();
                if (W.account() === who) banner(`Your last move to ${to} went through.`);
                return;
            }
            const known = e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
            state.textContent = e.status === 402 ? "There isn't enough Balance for that."
                : e.status === 403 ? "You're not an admin of that project."
                    : e.status === 422 ? 'That amount is not valid.'
                        : known ? 'The money could not be moved. Try again in a moment.'
                            : "We couldn't confirm that move. Try again: it won't move twice.";
            go.disabled = false;
        }
    }

    // ── Add money ────────────────────────────────────────────
    /** Payments closed at Billing (or Billing not answering): its words in place of the form, the same as Add Vibes. */
    function addClosed(words) {
        const dialog = $('w-add-dialog');
        for (const f of dialog.querySelectorAll('.w-field')) f.hidden = !!words;
        $('w-add-go').hidden = !!words;
        dialog.querySelector('.w-sheet-lede').textContent = words ? words.title
            : "You go to the provider's own secure checkout. Your Balance is credited when the payment confirms.";
        if (words) $('w-add-state').textContent = words.message;
        return !!words;
    }

    // Each open of Add money counts: a payments read answered after a later open (or another account) is dropped.
    let addOpens = 0;
    async function openAddMoney() {
        const dialog = $('w-add-dialog');
        const state = $('w-add-state');
        const who = W.account();
        const mine = ++addOpens;
        // The page's rates are as old as its load: payments are read again (and Billing's refusal kept) on each open.
        const check = await S.payments(DATA && DATA.rates);
        if (mine !== addOpens || W.account() !== who || !DATA) return;
        if (addClosed(check.words)) {
            if (!dialog.open) dialog.showModal();
            return;
        }
        state.textContent = balanceOpen() ? '' : "Balance isn't open yet.";
        $('w-add-amount').value = '';
        $('w-add-go').disabled = !balanceOpen();
        // Only the providers that answer with a hosted checkout are offered here; PowerChat is finished in the
        // product that started the tip, not in a wallet dialog.
        const providers = check.rates && check.rates.providers ? check.rates.providers : null;
        const labels = { stripe: 'A card (Stripe)', paypal: 'PayPal', nowpayments: 'Crypto (NOWPayments)' };
        const select = $('w-add-provider');
        select.replaceChildren();
        for (const key of Object.keys(labels)) {
            if (providers && providers[key] === false) continue;
            const o = document.createElement('option');
            o.value = key;
            o.textContent = labels[key];
            select.appendChild(o);
        }
        if (!select.options.length) {
            state.textContent = 'No payment provider is open right now.';
            $('w-add-go').disabled = true;
        }
        if (!dialog.open) dialog.showModal();
        setTimeout(() => $('w-add-amount').focus(), 0);
    }

    function updateAdd() {
        const nano = M.dollarsToNano($('w-add-amount').value);
        const go = $('w-add-go');
        if (!nano || BigInt(nano) <= 0n) { go.disabled = true; return; }
        $('w-add-state').textContent = '';
        go.disabled = !balanceOpen();
    }

    async function submitAdd() {
        const nano = M.dollarsToNano($('w-add-amount').value);
        const provider = $('w-add-provider').value;
        const state = $('w-add-state');
        const go = $('w-add-go');
        if (!nano) { state.textContent = 'Enter an amount in dollars, like 20.00.'; return; }
        if (BigInt(nano) % 10000000n !== 0n) { state.textContent = 'Use whole cents, like 20.00 or 20.50.'; return; }
        const cents = BigInt(nano) / 10000000n;
        if (cents > 100000000n) { state.textContent = 'That amount is above the single top-up limit.'; return; }
        go.disabled = true;
        state.textContent = 'Opening the checkout…';
        try {
            const out = await W.api('/api/wallet/topups', { method: 'POST', body: { provider, amount_cents: Number(cents) } });
            const url = out && out.checkout_url ? W.httpsUrl(out.checkout_url) : null;
            if (url) { window.location.assign(url.href); return; }
            state.textContent = 'The checkout did not open. Try again, or add money from OpenVibe.Live.';
            go.disabled = false;
        } catch (e) {
            if (e.status === 409 && e.body && e.body.code === 'billing.payments_closed') {
                // Billing's word: kept for this dialog and the Add Vibes sheet until a fresh read says open.
                addClosed(S.refuse(e.body.details && e.body.details.payments));
                return;
            }
            state.textContent = e.status === 422 ? "That amount isn't offered right now. Try another."
                : e.status === 409 ? 'That payment provider is not open right now.'
                    : e.status === 404 || e.status === 503 ? "Adding money isn't open yet."
                        : 'The checkout could not open. Try again in a moment.';
            go.disabled = false;
        }
    }

    // The card's plan is one account's: `member.who` is the account it shows a plan for (null: the card shows the offer,
    // as the page is served). Each read is for the account signed in when it went out; a later read wins over an earlier.
    // `member.seen` is the account the last read went out for.
    const member = { who: null, seen: undefined, offer: null, asked: 0 };

    /** Put the card back to the offer the page was served with: no account's plan or renewal date on it. */
    function memberOffer() {
        const amount = $('w-member-amount');
        const line = $('w-member-line');
        const go = $('w-member-open');
        if (!member.offer) return;
        amount.textContent = member.offer.amount;
        line.textContent = member.offer.line;
        if (go) go.textContent = member.offer.go;
        member.who = null;
    }

    async function paintMember() {
        const amount = $('w-member-amount');
        const line = $('w-member-line');
        if (!amount) return;
        if (!member.offer) member.offer = { amount: amount.textContent, line: line.textContent, go: ($('w-member-open') || {}).textContent };
        const ask = ++member.asked;
        for (let tries = 0; tries < 3; tries++) {
            const who = W.account();
            member.seen = who;
            // Another account's plan is never left on the card while this one is read.
            if (member.who !== null && member.who !== who) memberOffer();
            let out;
            try {
                out = await W.api('/api/wallet/membership');
            } catch {
                if (ask !== member.asked) return;
                if (W.account() !== who) continue;
                // Nothing read: the card keeps this account's own plan, and nobody else's.
                if (member.who !== who) memberOffer();
                return;
            }
            if (ask !== member.asked) return;
            // An answer read across a change of account may be either account's: it is dropped and read again.
            if (W.account() !== who) continue;
            const m = out && out.membership;
            if (!m) { memberOffer(); return; }
            amount.textContent = m.plan === 'pro' ? 'Pro' : 'Plus';
            line.textContent = `${m.status === 'cancelled' ? 'Ends' : 'Renews'} ${new Date(m.period_end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
            $('w-member-open').textContent = 'Manage';
            member.who = who;
            return;
        }
        // The account kept changing while it was read: the card shows nobody's plan.
        memberOffer();
    }

    function openVibes() {
        const rates = DATA && DATA.rates ? DATA.rates : null;
        const personal = DATA && DATA.balance && DATA.balance.personal;
        const who = W.account();
        S.openVibes({
            // The sheet reads payments again before it opens: by then this must still be the account it is for.
            still: () => W.account() === who && dataWho === who,
            rates,
            bitsPerUsd: DATA && DATA.vibes && DATA.vibes.bits_per_usd ? DATA.vibes.bits_per_usd : (rates && rates.bits_per_usd),
            balanceNano: personal ? String(personal.available_nano_usd) : null,
            canBuy: !!(DATA && DATA.state.vibes === 'open'),
            scale: scale(),
            withBalance: !oneCurrency(),
            onDone: () => load(),
        });
    }

    // ── Page ─────────────────────────────────────────────────
    function render() {
        renderCards();
        renderProjects();
        renderActivity();
    }

    /**
     * Another account is signed in than the one the page's numbers were read for: its Vibes, Balance, projects,
     * activity, the last word in the banner and every open money sheet (they show that account's Balance and projects)
     * go at once, so nothing of it is on screen while the one signed in now is read. True if anything was dropped.
     */
    function forOther() {
        if (dataWho === undefined || dataWho === W.account()) return false;
        clearTimeout(retryTimer);
        DATA = null;
        dataWho = undefined;
        banner('');
        render();
        renderActions();
        $('w-activity-empty').hidden = true;
        for (const d of document.querySelectorAll('#w-transfer-dialog, #w-add-dialog, dialog.w-vibes-sheet')) if (d.open) d.close();
        // A sheet still reading payments for the other account does not open either.
        addOpens += 1;
        S.close();
        return true;
    }

    // A read that fails for a moment (Billing restarting, a busy limit) is asked again, quietly, twice, before the page
    // says so (the owner, 12-11: "Your Vibes couldn't load" after going Back, and the page never tried again).
    // Each read is for the account signed in when it went out: one answered after another account was signed in may be
    // either account's, so it is dropped and the wallet is read again for the one signed in now.
    const RETRY_MS = [1500, 4000];
    let loading = null, retryTimer = 0;
    function load(attempt = 0) {
        if (loading) return loading;
        clearTimeout(retryTimer);
        loading = (async () => {
            if (!attempt) banner('');
            for (let tries = 0; tries < 3; tries++) {
                forOther();
                const who = W.account();
                try {
                    const fresh = await W.api('/api/wallet');
                    if (W.account() !== who) continue;
                    const shaky = fresh && fresh.state && ['unavailable', 'busy'].includes(fresh.state.vibes);
                    // Keep the numbers on screen while a retry is due: a good answer is never replaced by a shaky one.
                    if (shaky && attempt < RETRY_MS.length) {
                        if (!DATA) { DATA = fresh; dataWho = who; render(); renderActions(); note('w-vibes-note', 'Checking your Vibes again…', 'quiet'); }
                        retryTimer = setTimeout(() => load(attempt + 1), RETRY_MS[attempt]);
                        return;
                    }
                    // A history read that failed keeps the list already on screen (this account's own: another's
                    // went in forOther), never an empty one in its place. An earlier empty answer is not kept: it
                    // would say "No activity yet" over a history this read could not get (Vibes just added, say).
                    if (fresh && fresh.state && fresh.state.activity === 'unavailable' && DATA && dataWho === who
                        && !(DATA.state && DATA.state.activity === 'unavailable') && Array.isArray(DATA.activity) && DATA.activity.length > 0) {
                        fresh.activity = DATA.activity;
                        fresh.activity_source = DATA.activity_source;
                        fresh.state = { ...fresh.state, activity: 'open' };
                    }
                    DATA = fresh;
                    dataWho = who;
                    render();
                    renderActions();
                } catch (e) {
                    if (W.account() !== who) continue;
                    // Nothing read, but the page now stands for this account (its retries, its error): another account
                    // signed in after this is read at once (forOther), not left on this one's error.
                    if (!DATA) dataWho = who;
                    if (attempt < RETRY_MS.length) { retryTimer = setTimeout(() => load(attempt + 1), RETRY_MS[attempt]); return; }
                    if (DATA) return;   // the last good numbers stay (this account's: another's went in forOther)
                    banner("The wallet couldn't load right now.", true);
                    $('w-balance-amount').textContent = '—';
                    $('w-vibes-amount').textContent = '—';
                    $('w-coins-amount').textContent = '—';
                }
                return;
            }
            // The account kept changing while it was read: the page shows nobody's money, and stands for nobody, so
            // the next storage or focus event reads the account signed in then.
            forOther();
            dataWho = NOBODY;
            banner('Your account changed while the wallet was loading.', true);
        })().finally(() => { loading = null; });
        return loading;
    }
    // Back (or Forward) can show this page from the browser's page cache, with the numbers of when it was left: read again.
    window.addEventListener('pageshow', (e) => { if (e.persisted && DATA) load(); });

    function bind() {
        fillGlyphs();
        // Nothing in a card is actionable until its numbers are here (no spinner: a dimmed button is the wait).
        for (const id of ['w-add-money', 'w-move', 'w-get-vibes']) $(id).disabled = true;
        for (const chip of document.querySelectorAll('.w-chip')) {
            chip.addEventListener('click', () => { filter = chip.dataset.filter; applyFilter(); });
        }
        for (const close of document.querySelectorAll('[data-close]')) {
            close.addEventListener('click', () => { const d = close.closest('dialog'); if (d) d.close(); });
        }
        for (const dialog of document.querySelectorAll('dialog.ovk-sheet')) W.closeOnBackdrop(dialog);
        $('w-transfer-project').addEventListener('change', (e) => { transfer.project = e.target.value; });
        $('w-transfer-amount').addEventListener('input', updateTransfer);
        $('w-transfer-go').addEventListener('click', submitTransfer);
        $('w-add-amount').addEventListener('input', updateAdd);
        $('w-add-go').addEventListener('click', submitAdd);
        $('w-add-money').addEventListener('click', openAddMoney);
        $('w-move').addEventListener('click', () => {
            if (!balanceOpen()) { banner("Your Balance isn't open yet."); return; }
            if (!projects().length) { banner('Create a project on OpenVibe.Services first, then you can move money to it.'); return; }
            openTransfer(null);
        });
        $('w-get-vibes').addEventListener('click', openVibes);
        // Membership (12-08): the card says the plan; the sheet joins, switches or stops renewing.
        const memberBtn = $('w-member-open');
        if (memberBtn && window.OVWalletMembership) memberBtn.addEventListener('click', () => window.OVWalletMembership.open({ onDone: () => { load(); paintMember(); }, onGetVibes: openVibes }));
        paintMember();
        // Another tab signs in to another account (or out): the card drops the plan it shows and reads the one signed
        // in now. A tab only learns of it from the storage event, or when the person comes back to it.
        // The same for the page's own numbers: another account's Vibes, Balance and activity go, and this one's are read.
        const recheck = () => {
            if (member.seen !== W.account()) paintMember();
            if (forOther()) load();
        };
        window.addEventListener('storage', recheck);
        window.addEventListener('focus', recheck);
    }

    (async function start() {
        const user = await W.person();
        if (!user) return;
        W.navbar(user);
        bind();
        await load();
    })().catch(() => {
        banner("The wallet couldn't start. Reload the page.", false);
    });
}());
