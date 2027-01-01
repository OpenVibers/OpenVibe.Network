'use strict';
/**
 * names-first.js — the cards after a first sign-in (item 124): three names that are already alive, one tap sets it.
 * login.js loads this file only when it shows cards (withNames) and calls firstNames(done) for /login?names=first (a
 * new account made by a provider sign-in) and for the staff preview at /admin/names-preview. The cards are
 * openvibe-shared's (names.js, name-art.js, name-cards.js), loaded only here; when they, or the account's cards
 * (GET /api/auth/names/first), cannot be had, the page goes on at once, as today.
 * Tapping a name renames the account through the ordinary rename (POST /api/auth/username); closing keeps the first.
 * signupNames(field) draws the same cards above the sign-up form by e-mail (login.js, when the username policy says
 * names_dealt): the name field is filled from them and stays the person's own to type in; its rule for letters is said
 * only once they do.
 */
const NAMES_SHARED = ['/shared/names.js', '/shared/name-art.js', '/shared/name-cards.js'];

function namesScript(src) {
    return new Promise((ok, no) => {
        const s = document.createElement('script');
        s.src = src; s.onload = ok; s.onerror = no;
        document.head.appendChild(s);
    });
}
function namesToken() {
    try { return pageCookieToken() || localStorage.getItem('ov_token') || ''; } catch { return ''; }
}
async function namesApi(path, { method = 'GET', body, session = true } = {}) {
    const token = session ? namesToken() : '';
    const res = await fetch(API_BASE + path, {
        method, credentials: 'same-origin',
        // Sign-up has no session yet: no header rather than an empty one. With one, names are held for the account.
        headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'failed'), { status: res.status, code: data.code });
    return data;
}

/** The cards, then `done()`. In the preview nothing is changed and `done` is never called. */
async function firstNames(done, { preview = false } = {}) {
    const box = document.getElementById('names-cards'), note = document.getElementById('names-note');
    const purpose = document.getElementById('login-purpose');
    // Where the sign-in goes on to: its site's words come from it ("from OpenVibe.Live").
    const back = isOAuth ? params.get('redirect_uri') : requestedReturn();
    let state;
    try {
        [state] = await Promise.all([
            namesApi(preview ? '/api/auth/names/preview?return=' + encodeURIComponent(back || '') : '/api/auth/names/first'),
            NAMES_SHARED.reduce((p, src) => p.then(() => namesScript(src)), Promise.resolve()),
        ]);
    } catch (e) {
        if (preview) { setActivePanel('panel-names', { showTabs: false, showExtras: false }); note.hidden = false; note.textContent = 'The names preview is for staff, with the switch on staff or on.'; }
        else done();
        return;
    }
    if (!window.OVNameCards || !window.OVNames || !Array.isArray(state.cards) || !state.cards.length) { if (!preview) done(); return; }
    if (purpose) purpose.hidden = true;
    setActivePanel('panel-names', { showTabs: false, showExtras: false });
    let now = state.cards[0].name, version = state.identity_version, busy = false;
    const say = (text) => { note.hidden = !text; note.textContent = text; };
    const dealPath = '/api/auth/names/preview?return=' + encodeURIComponent(back || '');
    async function take(name, kept = false) {
        if (busy) return;
        if (preview) return say('This is a preview: ' + name + ' was not given to anybody.');
        if (name.toLowerCase() === now.toLowerCase()) return done();
        busy = true; say('Saving…');
        try {
            const next = await namesApi('/api/auth/username', { method: 'POST', body: {
                subject_id: state.subject_id, identity_version: version, username: name, confirm: true, idempotency_key: crypto.randomUUID() } });
            now = next.display_name || name; version = next.identity_version;
            done();
        } catch (e) {
            busy = false;
            // Closed: the cards are gone, so the person goes on as the name they have.
            if (kept) return done();
            say(e.status === 409 ? name + ' was just taken. Pick another.' : 'Your name could not be changed just now. You are ' + now + '; you can change it once on your account page.');
        }
    }
    const cards = window.OVNameArt && OVNameCards.mount(box, {
        hello: 'Hello! Which name is you?',
        cards: state.cards,
        suggested: state.suggested || undefined,
        onPick: (name, how) => take(name, !!(how && how.kept)),
        onOwn: (name) => take(name),
        onAgain: async () => {
            const d = preview ? await namesApi(dealPath) : await namesApi('/api/auth/names/deal', { method: 'POST',
                body: { return: back || undefined, offset: -new Date().getTimezoneOffset() } });
            return d.cards || d.names || [];
        },
        check: async (name) => {
            if (name.toLowerCase() === now.toLowerCase()) return { free: true, near: [] };
            const a = await namesApi('/api/auth/username/availability?username=' + encodeURIComponent(name));
            return { free: !!a.available, near: a.available ? [] : OVNames.near(name, [name]) };
        },
    });
    if (!cards) { if (!preview) done(); return; }
    const close = document.getElementById('names-close');
    close.hidden = false;
    close.onclick = () => {
        if (preview) return say('This is a preview: closing would keep the first name.');
        if (!cards || !cards.close()) done();
    };
}

/**
 * The cards at sign-up by e-mail: three names dealt and held for this visit (POST /api/auth/names/deal) above the form.
 * The name field takes the front card's name until the person types in it (or the browser fills it), and the small
 * picture in the field draws whatever it holds. The rest of the form is untouched: its order, autofill, the address
 * check, its errors. Nothing is loaded before the form is opened; when the cards cannot be had, the form is as before.
 */
let signupStarted = false;
async function signupNames(field) {
    const box = document.getElementById('signup-names'), face = document.getElementById('register-face');
    if (signupStarted || !box || !face || !field) return;
    signupStarted = true;
    const back = isOAuth ? params.get('redirect_uri') : requestedReturn();
    // The new account's names: held for this visit, which signs up with them, even in a browser signed in as another.
    const dealNow = () => namesApi('/api/auth/names/deal', { method: 'POST', session: false, body: { return: back || undefined, offset: -new Date().getTimezoneOffset() } });
    let first;
    try {
        [first] = await Promise.all([dealNow(), NAMES_SHARED.reduce((p, src) => p.then(() => namesScript(src)), Promise.resolve())]);
    } catch { return; }
    if (!window.OVNameCards || !window.OVNameArt || !Array.isArray(first.names) || !first.names.length) return;
    let follows = !field.value;
    // The rule for letters under the field is said once the person types a name of their own, not over a dealt one.
    const rule = document.getElementById('register-username-rule');
    const said = () => { if (rule) rule.hidden = follows; };
    const draw = () => {
        said();
        const name = field.value.trim();
        face.hidden = !name;
        field.parentElement.classList.toggle('has-face', !!name);
        if (name) OVNameArt.mount(face, name, { size: 32, still: true });
    };
    const fill = (name) => { said(); if (name && field.value !== name) { field.value = name; draw(); } };
    const cards = OVNameCards.mount(box, {
        hello: 'Which name is you?',
        cards: first.names,
        // "I'm VelvetComet": the name is in the field, and on to the next one.
        onPick: (name) => { follows = true; fill(name); document.getElementById('register-email')?.focus(); },
        onAgain: async () => (await dealNow()).names || [],
    });
    if (!cards) return;
    box.hidden = false;
    // A card brought forward (a tap, the arrows, a swipe, a new deal) fills the field while it follows the cards.
    box.addEventListener('pointerdown', (e) => { if (e.target.closest('.ovnc-card, .ovnc-again')) follows = true; }, true);
    box.addEventListener('keydown', (e) => { if (e.target.closest('.ovnc-card')) follows = true; }, true);
    new MutationObserver(() => { if (follows) fill(cards.name()); })
        .observe(box, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-checked'] });
    field.addEventListener('input', () => { follows = false; draw(); });
    if (follows) fill(first.names[0].name); else draw();
}
