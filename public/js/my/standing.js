/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): the "Your standing" card (plan card 07 ID-03).
   A signed-in person reads their own level from GET /api/v1/me/standing (server/identity/standing.js). Only their own
   answer, with their own token. Sites enforce the level signed into a session (in_force), not a fresh look: when the
   two differ (a promotion or a sanction not yet in the session), both are said, and the new one is said to apply once
   the session refreshes. Limits that grow with standing are "up to" the factor, since a site may cap one or keep it
   fixed. Why is drawn from reason codes in this page's own words: never an amount held, never a role. Anything this
   page does not know (a level, a factor, a name, a reason, what raises it) is said to be not available, never guessed.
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

/** The answer, checked: { now, inForce, why, next } or null when its level is not one this page knows. */
function stView(doc) {
    const now = stLevel(doc);
    if (!now) return null;
    const inForce = stLevel(doc.in_force);
    const why = stWhy(doc.why);
    let next;
    if (now.level === ST_TOP) next = { top: true };
    else if (typeof doc.next === 'string' && doc.next.trim()) next = { text: doc.next.trim().slice(0, 240) };
    else next = null;
    return { now, inForce, why, next };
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
    if (!v.next) body.append(p('What raises your standing is not available right now.', 'muted'));
    else body.append(p(v.next.top ? 'This is the top level.' : v.next.text));
}

async function loadStanding() {
    const card = document.getElementById('standing-card');
    if (!card) return;
    if (typeof isAnonSession === 'function' && isAnonSession()) { card.hidden = true; return; }
    try {
        renderStanding(await apiFetch('/api/v1/me/standing'));
    } catch {
        renderStanding(null);
    }
}
