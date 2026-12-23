'use strict';
/**
 * The shapes of the share events (Contracts share.v1).
 *
 *   a resource ref   { service, kind, id }
 *   a member         { subject, role: viewer | editor, expires_at?, added_by, added_at }
 *   a transfer       { to, keep_access, requested_at, expires_at, state }
 *
 * The events are share.granted, share.revoked, share.transfer.requested, share.transfer.accepted and
 * share.transfer.declined; their payloads carry ids only, never a title or content.
 *
 * The SDK emits the contract shape: subjects are typed `{ type: 'user', id: 'usr_…' }` refs and a
 * transfer is nested under `payload.transfer`. Older synthetic fixtures use flat strings; the parser
 * below is deliberately forgiving about where a field sits but never invents one: a field it cannot
 * read is null, and the caller treats that as "the event does not say enough".
 */
const { clean, iso, isSubject } = require('./store');

const SERVICE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const KIND_RE = /^[a-z][a-z0-9_-]{1,39}$/;
const ITEM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const first = (...values) => values.find((v) => v != null && v !== '') ?? null;

/** A canonical user subject from a string or a typed { type: 'user', id } ref, else null. */
function subjectOf(value) {
    if (typeof value === 'string') return isSubject(value) ? value : null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.type !== undefined && value.type !== 'user') return null;
    return isSubject(value.id) ? String(value.id) : null;
}

/** The resource an event is about, or null when the payload does not name one. */
function refOf(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const r = (p.resource && typeof p.resource === 'object') ? p.resource
        : (p.ref && typeof p.ref === 'object') ? p.ref
            : (p.item && typeof p.item === 'object') ? p.item : p;
    const service = clean(r.service, 40).toLowerCase();
    const kind = clean(r.kind, 40).toLowerCase();
    const id = clean(r.id != null ? r.id : r.item_id, 128);
    if (!SERVICE_RE.test(service) || !KIND_RE.test(kind) || !ITEM_RE.test(id)) return null;
    return { service, kind, id };
}

/** The person a grant names, or null. Contract: payload.subject; legacy: payload.member.subject/recipient. */
function memberOf(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const m = (p.member && typeof p.member === 'object') ? p.member : p;
    const subject = subjectOf(first(m.subject, m.subject_id, p.subject, p.subject_id, p.member_subject, p.recipient, p.to));
    if (!subject) return null;
    const role = clean(first(m.role, p.role), 20).toLowerCase() === 'editor' ? 'editor' : 'viewer';
    const addedBy = subjectOf(first(m.added_by, m.addedBy, p.added_by, p.addedBy, p.from, p.from_subject, p.owner, p.owner_subject, p.actor));
    return {
        subject,
        role,
        expiresAt: iso(first(m.expires_at, p.expires_at)),
        addedBy,
        addedAt: iso(first(m.added_at, p.added_at, p.granted_at, p.occurred_at)),
    };
}

/** The person a transfer names, or null. Contract: nested payload.transfer.from/to; legacy: flat strings. */
function partyOf(payload, which) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const t = p.transfer && typeof p.transfer === 'object' ? p.transfer : null;
    if (which === 'from') {
        return subjectOf(first(t && t.from, p.from, p.from_subject, p.owner, p.owner_subject, p.sender, p.actor));
    }
    return subjectOf(first(t && t.to, p.to, p.to_subject, p.recipient, p.buyer, p.subject));
}

/** The transfer fields from the contract's nested object, or a legacy flat payload. */
function transferOf(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const t = p.transfer && typeof p.transfer === 'object' ? p.transfer : p;
    return {
        id: clean(first(t.id, t.transfer_id, p.transfer_id), 64) || null,
        from: partyOf(payload, 'from'),
        to: partyOf(payload, 'to'),
        keepAccess: t.keep_access === true || p.keep_access === true,
        requestedAt: iso(first(t.requested_at, p.requested_at)),
        expiresAt: iso(first(t.expires_at, p.expires_at)),
        state: clean(first(t.state, p.state), 16) || null,
    };
}

/** The owner of the item, from the event's payload (typed or string), subject or actor when they are a person. */
function ownerOf(event, payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const fromPayload = subjectOf(first(p.owner, p.owner_subject, p.added_by, p.from, p.from_subject, p.actor));
    if (fromPayload) return fromPayload;
    const s = event && event.subject;
    const fromSubject = subjectOf(s);
    if (fromSubject) return fromSubject;
    return subjectOf(event && event.actor);
}

/** When the event happened, as an ISO instant. */
function whenOf(event) {
    return iso(event && event.occurred_at) || iso(event && event.timestamp) || new Date().toISOString();
}

module.exports = { refOf, memberOf, partyOf, transferOf, ownerOf, whenOf, subjectOf };
