/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): the "Your standing" card (plan card 07 ID-03).
   A signed-in person reads their own level from GET /api/v1/me/standing (server/identity/standing.js): its name,
   how it scales their limits on every site, why, and what raises it. Only their own answer, with their own token;
   no other person's level or balance, and the level is never shown as access, a role or credit. The limits that
   never scale (file size, disk, things at once, apps, services and people not signed in) are said plainly. An
   answer it does not know draws nothing but "not available". Classic script: my/core.js's apiFetch.
   ═══════════════════════════════════════════════════════════════ */
const ST_FACTORS = [0.5, 1, 2, 4, 8];

/** How the level scales a person's limits, in words; null for a factor this page does not know. */
function stLimitWords(factor) {
    if (factor === 0.5) return 'half of what a new account gets';
    if (factor === 1) return 'the same as a new account';
    return ST_FACTORS.includes(factor) ? `${factor} times what a new account gets` : null;
}

/** The answer, checked: { name, limits, reasons[], next } or null when it is not one this page knows. */
function stView(doc) {
    if (!doc || typeof doc !== 'object') return null;
    const level = doc.level;
    const factor = Number(doc.factor);
    if (!Number.isInteger(level) || level < 0 || level > 4 || ST_FACTORS[level] !== factor) return null;
    const name = String(doc.name || '').trim().slice(0, 40);
    const limits = stLimitWords(factor);
    if (!name || !limits) return null;
    const reasons = (Array.isArray(doc.reasons) ? doc.reasons : [])
        .filter((r) => typeof r === 'string' && r.trim()).slice(0, 6).map((r) => r.trim().slice(0, 120));
    const next = typeof doc.next === 'string' && doc.next.trim() ? doc.next.trim().slice(0, 240) : null;
    return { name, limits, reasons, next };
}

function renderStanding(doc) {
    const card = document.getElementById('standing-card');
    const body = document.getElementById('standing-body');
    if (!card || !body) return;
    const v = stView(doc);
    body.replaceChildren();
    card.hidden = false;
    const p = (text, cls) => { const n = document.createElement('p'); if (cls) n.className = cls; n.textContent = text; return n; };
    if (!v) {
        body.append(p('Your standing is not available right now. Your limits stay as they are.', 'muted'));
        return;
    }
    const level = document.createElement('p');
    const strong = document.createElement('strong');
    strong.textContent = v.name;
    level.append(strong, `: your limits are ${v.limits}.`);
    body.append(level);
    if (v.reasons.length) {
        const list = document.createElement('ul');
        list.className = 'st-why';
        list.setAttribute('aria-label', 'Why');
        for (const r of v.reasons) { const li = document.createElement('li'); li.textContent = r; list.append(li); }
        body.append(list);
    }
    body.append(p(v.next || 'This is the top level.'));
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
