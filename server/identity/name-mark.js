'use strict';

// 12-16, the owner: "users are still missing their hats/equips/name effects and other shit they have setup in their
// network inventory account … that needs to applies to user's names everywhere across all sites". A name element
// carries its person's Network subject when it has a valid one, else the username for openvibe-shared items.js to
// resolve. AI, relayed, system, anonymous and invalid names stay unmarked.
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const USERNAME_RE = /^[A-Za-z0-9_.-]{1,40}$/;

function subjectOf(p) {
    if (!p || p.is_ai || p.is_relay || p.is_system || p.origin === 'ai') return null;
    const s = p.subject || p.subject_id || p.owner_subject || p.author_subject || null;
    return SUBJECT_RE.test(String(s || '')) ? String(s) : null;
}

function usernameOf(p) {
    if (!p || p.is_ai || p.is_relay || p.is_system || p.origin === 'ai' || p.is_anon) return null;
    const u = String(p.username || '');
    return USERNAME_RE.test(u) ? u : null;
}

/** The attribute a visible name element carries (` data-ov-subject="usr_…"` or ` data-ov-user="name"`), or ''. */
function nameAttr(p) {
    const s = subjectOf(p);
    if (s) return ` data-ov-subject="${s}"`;
    const u = usernameOf(p);
    return u ? ` data-ov-user="${u}"` : '';
}

module.exports = { nameAttr, subjectOf, usernameOf, SUBJECT_RE, USERNAME_RE };
