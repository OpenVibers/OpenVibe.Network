'use strict';
// The one-time line for a username Network made up at sign-in: "Your name here is vibe_k3x9. Change it?" It shows
// while GET /api/auth/username answers made_up (not yet changed or pressed away, at most 30 days), checks a name as it
// is typed and saves through the same rename as the username editor (my/username.js paints the answer).
// With names dealt (the answer says names_dealt, switch on), the line opens the same living cards as the first sign-in
// (openvibe-shared name-cards.js): three names held for this account, Deal again, Type my own; a tap is the one change.
// "Keep it" stays the line's own button. When the cards cannot be had, the field is there as without them. The bell's
// notice leads here (/my#made-up).
const MADE_UP_ENDPOINT = '/api/auth/username';
const MADE_UP_SHARED = ['/shared/names.js', '/shared/name-art.js', '/shared/name-cards.js'];
const madeUpScript = (src) => new Promise((ok, no) => {
    if (document.querySelector('script[data-made-up="' + src + '"]')) return ok();
    const s = document.createElement('script');
    s.src = src; s.dataset.madeUp = src; s.onload = ok; s.onerror = no;
    document.head.appendChild(s);
});

function paintMadeUp(state, { sameAccount, saved }) {
    const el = (id) => document.getElementById('made-up' + (id ? '-' + id : ''));
    const box = el(), form = el('form'), input = el('input'), save = el('save'), keep = el('keep'), said = el('said');
    if (!box || !state) return;
    const tell = (text, error = false) => { said.toggleAttribute('data-error', error); said.textContent = text; };
    if (!state.made_up) {
        // A change just made here keeps its one sentence; anything else takes the line away.
        if (box.dataset.done !== '1') box.hidden = true;
        form.hidden = true;
        return;
    }
    el('name').textContent = state.display_name;
    box.hidden = form.hidden = false;
    box.dataset.state = JSON.stringify({ subject_id: state.subject_id, identity_version: state.identity_version });
    if (box.dataset.started) return;
    box.dataset.started = '1';
    let ticket = 0, debounce, ready = null, reauth = false, pending = null, busy = false, cards = null;
    const current = () => JSON.parse(box.dataset.state);
    if (location.hash === '#made-up') box.scrollIntoView?.({ block: 'start' });

    function check() {
        clearTimeout(debounce);
        ready = null;
        save.disabled = true;
        input.removeAttribute('aria-invalid');
        const name = input.value, mine = ++ticket;
        if (!name) return tell('');
        const bad = (text) => { input.setAttribute('aria-invalid', 'true'); tell(text, true); };
        const problem = usernameInput.problem(name, state.policy, null);
        if (problem) return bad(problem);
        if (name.toLowerCase() === state.username) return bad('That is your name now.');
        tell('Checking…');
        debounce = setTimeout(async () => {
            try {
                const answer = await apiFetch(MADE_UP_ENDPOINT + '/availability?username=' + encodeURIComponent(name));
                if (mine !== ticket) return;
                if (!answer.available || answer.kind !== 'rename') {
                    return bad(answer.error === 'That username is unavailable.' || !answer.error
                        ? 'Somebody has @' + name + ' or it is kept back. Try another.' : answer.error);
                }
                ready = name;
                save.disabled = false;
                tell('@' + name + ' is free. You can change your name once.');
            } catch (err) {
                if (mine !== ticket) return;
                bad(err.status === 429 ? 'Too many checks. Wait a moment.' : 'Could not check that name. Try again.');
            }
        }, 350);
    }

    async function change(ev) {
        ev.preventDefault();
        if (reauth) return location.assign('/login?reauth=1&return=%2Fmy');
        if (!ready || ready !== input.value || save.disabled) return;
        await rename(ready);
    }
    // The one change: from the field or from a card.
    async function rename(name) {
        if (busy) return;
        if (!sameAccount()) return tell('You switched accounts. Reload this page.', true);
        const body = { ...current(), username: name, confirm: true };
        const request = JSON.stringify(body);
        if (pending?.request !== request) pending = { request, key: crypto.randomUUID() };
        busy = save.disabled = keep.disabled = input.readOnly = true;
        tell('Saving…');
        try {
            const next = await apiFetch(MADE_UP_ENDPOINT, { method: 'POST', body: JSON.stringify({ ...body, idempotency_key: pending.key }) });
            box.dataset.done = '1';
            if (cards) { cards.destroy(); cards = null; el('cards').hidden = true; }
            tell('Done. You are @' + next.display_name + ' now. Your old name still leads to you.');
            saved(next);
        } catch (err) {
            busy = input.readOnly = keep.disabled = false;
            if (err.status === 401 || err.code === 'username.reauth_required') {
                reauth = true;
                save.disabled = false;
                save.dataset.reauth = '1';
                save.textContent = 'Sign in again';
                tell('To change your name, sign in again first. Nothing was changed.', true);
            } else tell(err.status === 409 ? 'That name was just taken, or your account changed. Try another.'
                : err.status === 403 ? 'Your name cannot be changed now.' : 'Could not change your name. Try again.', true);
        }
    }

    keep.onclick = async () => {
        if (!sameAccount()) return tell('You switched accounts. Reload this page.', true);
        keep.disabled = save.disabled = input.readOnly = true;
        try {
            await apiFetch(MADE_UP_ENDPOINT + '/made-up/dismiss', { method: 'POST', body: JSON.stringify({ subject_id: current().subject_id }) });
            box.hidden = true;
            if (cards) { cards.destroy(); cards = null; }
        } catch {
            keep.disabled = input.readOnly = false;
            save.disabled = !ready && !reauth;
            tell('Could not close this. Try again.', true);
        }
    };
    input.addEventListener('input', check);
    form.addEventListener('submit', change);
    const dealNow = () => apiFetch('/api/auth/names/deal', { method: 'POST', body: JSON.stringify({ offset: -new Date().getTimezoneOffset() }) });
    if (state.names_dealt === true) dealCards();
    async function dealCards() {
        let first;
        try {
            [first] = await Promise.all([dealNow(), MADE_UP_SHARED.reduce((p, src) => p.then(() => madeUpScript(src)), Promise.resolve())]);
        } catch { return; }
        if (!window.OVNameCards || !window.OVNameArt || !Array.isArray(first.names) || !first.names.length || box.dataset.done === '1' || box.hidden) return;
        cards = OVNameCards.mount(el('cards'), {
            hello: 'Which name is you?',
            cards: first.names,
            onPick: (name) => rename(name),
            onOwn: (name) => rename(name),
            onAgain: async () => (await dealNow()).names || [],
            check: async (name) => {
                if (name.toLowerCase() === state.username) return { free: false, near: [] };
                const a = await apiFetch(MADE_UP_ENDPOINT + '/availability?username=' + encodeURIComponent(name));
                const free = !!a.available && a.kind === 'rename';
                return { free, near: free || !window.OVNames ? [] : OVNames.near(name, [name]) };
            },
        });
        if (!cards) return;
        el('cards').hidden = false;
        form.classList.add('has-cards');
    }
}
