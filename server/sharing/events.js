'use strict';
/**
 * The share events, and Network's index of what is shared with whom (design 2026-11-06,
 * SHARING-DESIGN-2026-11-06.md).
 *
 * OpenVibe.Events delivers every share event to Network (POST /internal/events). Network keeps the
 * index the events build (server/sharing/store.js):
 *
 *   - "Shared with me": the items other people shared with this person (openvibe.network/shared).
 *   - "People you've shared with": the picker's suggestions, from this person's own history only.
 *   - the pending transfers, with the Accept and Decline links to the item.
 *
 * The owning services' share workers send the recipient notifications (share.added,
 * share.access_requested, share.transfer.requested, share.transfer.answered) through Network's
 * notification API, respecting notify:false and role/expiry edits; Network's event consumer only
 * projects the ACL index, so an event never produces a second notice.
 *
 * Event payloads carry ids only (never a title), so a row knows a service, a kind and an id; the
 * title and the item's own link come from the owning service's share API when it answers
 * (server/sharing/item.js).
 */
const store = require('./store');
const { refOf, memberOf, transferOf, ownerOf, whenOf } = require('./refs');

const TOPICS = Object.freeze([
    'share.granted',
    'share.revoked',
    'share.transfer.requested',
    'share.transfer.accepted',
    'share.transfer.declined',
    'share.access.requested',
]);

// The notification kinds the owning services send through Network's notification API. Kept here as
// the shared vocabulary; this consumer does not send them (the service worker knows silent grants).
const KINDS = Object.freeze({
    added: 'share.added',
    accessRequested: 'share.access_requested',
    transferRequested: 'share.transfer.requested',
    transferAnswered: 'share.transfer.answered',
});

/** share.granted: the item joins the person's list (role/expiry changes update silently too). */
async function granted(ctx, event, ref, payload, now) {
    // Audience metadata is owner-targeted (the SDK emits it so consumers can invalidate a projection),
    // not a membership to add.
    if (payload.reason === 'audience_changed') return 'ignored:audience';
    const member = memberOf(payload);
    if (!member) return 'ignored:payload';
    const owner = member.addedBy || ownerOf(event, payload);
    if (!owner) return 'ignored:owner';
    if (await store.anyErased(ctx.db, [member.subject, owner])) return 'ignored:erased';
    const stored = await store.recordGrant(ctx.db, {
        recipient: member.subject,
        owner,
        service: ref.service,
        kind: ref.kind,
        itemId: ref.id,
        role: member.role,
        expiresAt: member.expiresAt,
        grantedAt: member.addedAt || now,
        eventAt: now,
        eventId: event.event_id,
    });
    return stored ? 'indexed' : 'ignored:late';
}

/** share.revoked: a member leaves the list; a cancelled/expired preview updates its transfer only. */
async function revoked(ctx, event, ref, payload, now) {
    const reason = String(payload.reason || '');
    if (reason === 'transfer_cancelled' || reason === 'transfer_expired') {
        const id = payload.transfer_id ? String(payload.transfer_id).slice(0, 64) : null;
        if (!id) return 'ignored:payload';
        const changed = await store.recordTransferState(ctx.db, id, reason === 'transfer_expired' ? 'expired' : 'cancelled', now);
        return changed ? 'revoked' : 'ignored:unknown';
    }
    if (reason === 'audience_changed') return 'ignored:' + reason;
    // member_removed, member_expired and ownership_changed revoke the named person's membership.
    const member = memberOf(payload);
    if (!member) return 'ignored:payload';
    const changed = await store.recordRevocation(ctx.db, {
        recipient: member.subject,
        service: ref.service,
        kind: ref.kind,
        itemId: ref.id,
        revokedAt: now,
        eventId: event.event_id,
    });
    return changed ? 'revoked' : 'ignored:unknown';
}

/** share.transfer.requested: the offer waits for the recipient; a terminal row never reopens. */
async function transferRequested(ctx, event, ref, payload, now) {
    const info = transferOf(payload);
    const from = info.from || ownerOf(event, payload);
    const to = info.to;
    if (!from || !to) return 'ignored:payload';
    if (await store.anyErased(ctx.db, [from, to])) return 'ignored:erased';
    const stored = await store.recordTransfer(ctx.db, {
        id: info.id,
        service: ref.service,
        kind: ref.kind,
        itemId: ref.id,
        from,
        to,
        keepAccess: info.keepAccess,
        state: 'pending',
        requestedAt: info.requestedAt || now,
        expiresAt: info.expiresAt,
        eventAt: now,
        eventId: event.event_id,
    });
    return stored ? 'indexed' : 'ignored:terminal';
}

/** share.transfer.accepted / .declined: the offer is answered; accepted moves ownership in the index. */
async function transferAnswered(ctx, event, ref, payload, now, accepted) {
    const info = transferOf(payload);
    const from = info.from || ownerOf(event, payload);
    const to = info.to;
    if (!from || !to) return 'ignored:payload';
    if (await store.anyErased(ctx.db, [from, to])) return 'ignored:erased';
    const state = accepted ? 'accepted' : 'declined';
    const keepAccess = info.keepAccess;
    const stored = await store.recordTransfer(ctx.db, {
        id: info.id,
        service: ref.service,
        kind: ref.kind,
        itemId: ref.id,
        from,
        to,
        keepAccess,
        state,
        requestedAt: info.requestedAt || now,
        expiresAt: info.expiresAt,
        answeredAt: now,
        eventAt: now,
        eventId: event.event_id,
    });
    if (!stored) return 'ignored:terminal';
    if (accepted) {
        await store.recordTransferAcceptance(ctx.db, {
            service: ref.service, kind: ref.kind, itemId: ref.id, from, to, keepAccess, at: now, eventId: event.event_id,
        });
    }
    return 'indexed';
}

/** share.access.requested: the owning service notifies the owner; Network keeps no request row. */
async function accessRequested() {
    return 'ignored:notify_owned';
}

/**
 * One share event: update Network's index.
 * @returns {Promise<{outcome: string, detail?: object}>}
 */
async function applyShareEvent(ctx, event) {
    const type = String(event.event_type || '');
    if (!TOPICS.includes(type)) return { outcome: 'ignored:type' };
    const payload = (event.payload && typeof event.payload === 'object') ? event.payload : {};
    const ref = refOf(payload);
    if (!ref) return { outcome: 'ignored:payload' };
    // The producer must own the resource it reports: another service cannot write a share event for it.
    if (String(event.source || '') !== ref.service) return { outcome: 'ignored:source', detail: { resource: ref } };
    const now = whenOf(event);
    // One transaction per event: the erased-account check holds its lock until the rows are written.
    const outcome = await ctx.db.tx(async () => {
        if (type === 'share.granted') return await granted(ctx, event, ref, payload, now);
        if (type === 'share.revoked') return await revoked(ctx, event, ref, payload, now);
        if (type === 'share.transfer.requested') return await transferRequested(ctx, event, ref, payload, now);
        if (type === 'share.transfer.accepted') return await transferAnswered(ctx, event, ref, payload, now, true);
        if (type === 'share.transfer.declined') return await transferAnswered(ctx, event, ref, payload, now, false);
        if (type === 'share.access.requested') return await accessRequested(ctx, event, ref, payload, now);
        return 'ignored:type';
    });
    return { outcome, detail: { resource: ref } };
}

module.exports = { applyShareEvent, TOPICS, KINDS };
