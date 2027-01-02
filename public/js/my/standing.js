/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): the "Your standing" card (plan card 07 ID-03).
   A signed-in person reads their own level from GET /api/v1/me/standing (server/identity/standing.js). Only their own
   answer, with their own token. Sites enforce the level signed into a session (in_force), not a fresh look: when the
   two differ (a promotion or a sanction not yet in the session), both are said, and the new one is said to apply once
   the session refreshes. Limits that grow with standing are "up to" the factor, since a site may cap one or keep it
   fixed. Why is drawn from reason codes in this page's own words: never an amount held, never a role. What raises it
   is drawn the same way from `steps`, the server's way to the next level from its policy (days still to wait, go-lives,
   thresholds; Vibes in the units the person's wallet shows), never from free text. When what the person holds could not
   be read (holdings: 'unavailable'), that is said: it was not counted as none. Anything this page does not know (a
   level, a factor, a name, a reason, a step) is said to be not available, never guessed.
   Classic script: my/core.js's apiFetch.
   ═══════════════════════════════════════════════════════════════ */
const ST_LEVELS = [
    { name: 'Limited', factor: 0.5 },
    { name: 'New', factor: 1 },
    { name: 'Member', factor: 2 },
    { name: 'Regular', factor: 4 },
    { name: 'Trusted', factor: 8 },
];
const ST_TOP = ST_LEVELS.length - 1;

// The reason codes this page knows, in its own words (server/identity/standing.js WHY). n: a whole count, when it has one.
const ST_WHY = {
    banned: { say: () => 'the account is banned' },
    set_by_openvibe: { say: () => 'raised by OpenVibe for this account' },
    unverified: { say: () => 'the email is not verified' },
    young: { say: () => 'the account is under three days old' },
    member: { say: () => 'a verified member' },
    member_days: { n: true, say: (n) => `a member for ${n} days` },
    sanctions: { n: true, say: (n) => `${n} sanction${n === 1 ? '' : 's'} in the last 90 days` },
    went_live: { n: true, say: (n) => `went live ${n === 1 ? 'once' : `${n} times`}` },
    passkey: { say: () => 'signs in with a passkey' },
    vibes: { say: () => 'holds Vibes' },
    opencoins: { say: () => 'holds OpenCoins' },
    kept: { say: () => 'kept from your last check, while what you hold cannot be checked' },
};

/** A level exactly as this page knows it ({ level, name, factor } all agreeing), else null. */
function stLevel(doc) {
    if (!doc || typeof doc !== 'object') return null;
    const { level, name, factor } = doc;
    if (!Number.isInteger(level) || level < 0 || level > ST_TOP) return null;
    const known = ST_LEVELS[level];
    if (typeof factor !== 'number' || factor !== known.factor || name !== known.name) return null;
    return { level, name: known.name, factor: known.factor };
}

/** How a level scales the limits that grow with standing, in words. */
function stLimitWords(factor) {
    if (factor === 0.5) return 'limits that grow with standing are half of what a new account gets';
    if (factor === 1) return 'limits that grow with standing are the same as a new account gets';
    return `limits that grow with standing are up to ${factor} times what a new account gets`;
}

/** The reasons from their codes: { said[], incomplete } (incomplete when one is missing, unknown or malformed). */
function stWhy(why) {
    if (!Array.isArray(why)) return { said: [], incomplete: true };
    const said = [];
    let incomplete = false;
    for (const w of why.slice(0, 8)) {
        const k = w && typeof w === 'object' && typeof w.code === 'string' && Object.prototype.hasOwnProperty.call(ST_WHY, w.code) ? ST_WHY[w.code] : null;
        if (!k || (k.n && !(Number.isInteger(w.n) && w.n > 0 && w.n < 1e6))) { incomplete = true; continue; }
        const text = k.say(w.n);
        if (!said.includes(text)) said.push(text);
    }
    if (why.length > 8) incomplete = true;
    return { said, incomplete };
}

// The steps toward the next level this page knows, in its own words (server/identity/standing.js STEP). n: 'days' a whole
// number of days still to wait, 'count' a whole count, 'vibes' a Vibes threshold in the wallet's units (optional).
const stDays = (n) => (n === 1 ? '1 day' : `${n} days`);
const ST_STEP = {
    ban_lifted: { n: false, say: () => 'a ban limits the account until OpenVibe lifts it' },
    sanctions_lift: { n: 'days?', say: (n) => (n ? `a sanction limits the account for 90 days; this one lifts by itself in ${stDays(n)}` : 'a sanction limits the account for 90 days; it lifts by itself 90 days after the last one') },
    verify_email: { n: false, say: () => 'verify your email' },
    member_wait: { n: 'days', say: (n) => `wait ${n === 1 ? '1 more day' : `${n} more days`}, until the account is three days old` },
    go_live: { n: 'count', say: (n) => (n === 1 ? 'go live once' : `go live ${n} times in all`) },
    go_live_more: { n: 'count', say: (n) => (n === 1 ? 'go live once more' : `go live ${n} more times`) },
    passkey_add: { n: false, say: () => 'add a passkey' },
    passkey_add_wait: { n: 'days', say: (n) => `add a passkey (it counts once the account is a week old, in ${stDays(n)})` },
    passkey_wait: { n: 'days', say: (n) => `wait ${stDays(n)} for your passkey to count, once the account is a week old` },
    vibes_any: { n: false, say: () => 'hold any Vibes' },
    opencoins: { n: 'count', say: (n) => `hold ${n.toLocaleString('en-US')} OpenCoins` },
    regular_wait: { n: 'days', say: (n) => `stay ${n === 1 ? '1 more day' : `${n} more days`}, until the account is 30 days old` },
    vibes_worth: { n: 'vibes?', say: (n) => (n ? `hold ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })} Vibes` : 'hold enough Vibes (how many is not available right now)') },
};

/** One step's n as its code wants it, else undefined (missing where optional) or NaN (malformed). */
function stStepN(kind, n) {
    if (!kind) return n === undefined ? undefined : NaN;
    const optional = kind.endsWith('?');
    if (n === undefined && optional) return undefined;
    const k = kind.replace('?', '');
    if (k === 'vibes') return typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1e12 && Math.abs(Math.round(n * 100) - n * 100) < 1e-6 ? n : NaN;
    return Number.isInteger(n) && n > 0 && n < 1e6 ? n : NaN;
}

/** The way to the next level from its codes: { text, incomplete } or null when none of it is known. */
function stNext(steps, now) {
    if (!steps || typeof steps !== 'object' || !Array.isArray(steps.steps)) return null;
    const { to, mode } = steps;
    const target = to === null ? null : stLevel(Number.isInteger(to) && to >= 0 && to <= ST_TOP ? { level: to, ...ST_LEVELS[to] } : null);
    if (now.level === 0 ? to !== null : !(target && target.level > now.level)) return null;
    if (mode !== 'all' && mode !== 'any') return null;
    const said = [];
    let incomplete = steps.steps.length > 8;
    for (const st of steps.steps.slice(0, 8)) {
        const k = st && typeof st === 'object' && typeof st.code === 'string' && Object.prototype.hasOwnProperty.call(ST_STEP, st.code) ? ST_STEP[st.code] : null;
        const n = k ? stStepN(k.n, st.n) : NaN;
        if (!k || Number.isNaN(n)) { incomplete = true; continue; }
        const text = k.say(n);
        if (!said.includes(text)) said.push(text);
    }
    if (!said.length) return null;
    const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
    if (!target) return { text: `${cap(said.join('; '))}.`, incomplete };
    const joined = said.length === 1 ? said[0] : `${said.slice(0, -1).join(', ')} ${mode === 'all' ? 'and' : 'or'} ${said[said.length - 1]}`;
    return { text: `To become ${target.name === 'Trusted' ? target.name : `a ${target.name}`}: ${joined}.`, incomplete };
}

/** The answer, checked: { now, inForce, why, next, unread } or null when its level is not one this page knows. */
function stView(doc) {
    const now = stLevel(doc);
    if (!now) return null;
    const inForce = stLevel(doc.in_force);
    const why = stWhy(doc.why);
    const next = now.level === ST_TOP ? { top: true } : stNext(doc.steps, now);
    return { now, inForce, why, next, unread: doc.holdings === 'unavailable' };
}

function renderStanding(doc) {
    const card = document.getElementById('standing-card');
    const body = document.getElementById('standing-body');
    if (!card || !body) return;
    const v = stView(doc);
    body.replaceChildren();
    card.hidden = false;
    const p = (text, cls) => { const n = document.createElement('p'); if (cls) n.className = cls; n.textContent = text; return n; };
    const named = (lead, name, rest) => {
        const n = document.createElement('p');
        const strong = document.createElement('strong');
        strong.textContent = name;
        n.append(lead, strong, rest);
        return n;
    };
    if (!v) {
        body.append(p('Your standing is not available right now. Your limits stay as they are.', 'muted'));
        return;
    }
    // What sites enforce: the level signed into the session. A fresh look that differs applies only once it is signed.
    if (v.inForce) {
        body.append(named('In force now: ', v.inForce.name, `. Your ${stLimitWords(v.inForce.factor)}.`));
        if (v.inForce.level !== v.now.level) {
            body.append(named('Your standing is now ', v.now.name, ` (${stLimitWords(v.now.factor)}). It applies on each site once your session there refreshes; until then the level above is the one in force.`));
        }
    } else {
        body.append(named('Your standing is now ', v.now.name, ` (${stLimitWords(v.now.factor)}).`));
        body.append(p('Which level your current session carries is not available right now, so the limits in force may differ.', 'muted'));
    }
    if (v.why.said.length) {
        const list = document.createElement('ul');
        list.className = 'st-why';
        list.setAttribute('aria-label', 'Why');
        for (const r of v.why.said) { const li = document.createElement('li'); li.textContent = r; list.append(li); }
        body.append(list);
    }
    if (v.why.incomplete) body.append(p(v.why.said.length ? 'Some of why is not available right now.' : 'Why is not available right now.', 'muted'));
    // Unknown is not none: what could not be read was not counted against them.
    if (v.unread) body.append(p('What you hold could not be checked right now. It is not counted as none: your standing is never lowered for it, and it may rise once it can be checked.', 'muted'));
    if (!v.next) body.append(p('What raises your standing is not available right now.', 'muted'));
    else {
        body.append(p(v.next.top ? 'This is the top level.' : v.next.text));
        if (v.next.incomplete) body.append(p('Some of what raises your standing is not available right now.', 'muted'));
    }
}

async function loadStanding() {
    const card = document.getElementById('standing-card');
    if (!card) return;
    if (typeof isAnonSession === 'function' && isAnonSession()) { card.hidden = true; return; }
    let doc = null;
    try { doc = await apiFetch('/api/v1/me/standing'); } catch { /* said as not available */ }
    renderStanding(doc);
    // The top card's chip says the same level (my/card.js).
    if (typeof meStanding === 'function') meStanding(doc);
}
