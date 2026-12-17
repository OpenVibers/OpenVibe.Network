'use strict';

const contracts = require('openvibe-contracts');
const relay = require('../developer/event-relay');
const EVENT = 'network.username.changed';

// Appended *inside* the mutation, in addition to the existing coalesced network.user.updated.
// No former spelling, staff reason, expiry, email, receipt or credentials in this projection.
async function publish(db, user, kind, at) {
    const { subject_id, display_name, identity_version } = user;
    const payload = { subject_id, username: user.username.toLowerCase(), display_name: display_name || user.username, identity_version, kind };
    const env = {
        event_id: contracts.ids.newId('event', at), event_type: EVENT, version: 1, source: 'network',
        timestamp: new Date(at).toISOString(), visibility: 'internal', actor: { type: 'system', id: 'network' },
        subject: { type: 'user', id: subject_id, revision: identity_version }, payload,
    };
    contracts.assertValid('events.event-envelope@1', env);
    // The dual-write is compatible while Contracts rolls through its consumers.
    if (contracts.usernames) contracts.assertValid(EVENT + '@1', payload);
    await relay.writerFor(db).enqueue(env);
    db.afterCommit(() => relay.outboxFor(db)?.kick());
}

// Keep a security notification in the same transaction; no push/SMTP or follower fan-out before commit.
async function notify(db, user, kind) {
    const { NotificationService } = require('../notifications/notification-service');
    const service = new NotificationService(db);
    await service.create({
        user_id: user.id, type: 'USERNAME_CHANGED', category: 'system', service: 'network', priority: 'critical', silent: true,
        title: kind === 'recovery' ? 'Username restored' : 'Username changed',
        message: 'Your OpenVibe username is now @' + user.display_name + '. If this was not you, secure your account and contact support.',
        url: 'https://openvibe.network/account/username#username',
    }, { securityNotice: true });
}
module.exports = { publish, notify, EVENT };
