'use strict';
const assert = require('node:assert/strict');
const { local } = require('./read-only');

module.exports = async function chat(load, { before, held, after }) {
    const h = await load('./test/helpers').boot({ env: { CHAT_SLASH_COMMANDS_ENABLED: 'true' } });
    try {
        const source = load('./server/chat/network-friends');
        const a = h.addUser(before.a.username, before.a), b = h.addUser(before.b.username, before.b);
        // A third, non-claiming peer is necessary: B must not already belong to this DM.
        const peer = h.addUser('proofpeer', { subject: load('openvibe-contracts').ids.newId('user') });
        const project = async (user, account) => {
            const row = { ...h.live.users.get(user.id), username: account.username, display_name: account.display_name };
            h.live.users.set(user.id, row);
            h.netFriends.names.set(user.subject_id, row);
            await h.ctx.upsertUser(row);
        };
        for (const user of [a, b, peer]) await h.ctx.upsertUser(h.live.users.get(user.id));
        const api = (user, route, body) => h.http(body ? 'POST' : 'GET', '/api/' + route, { token: user.token, body });
        const dm = 'dm/conversations';
        const compose = () => api(peer, dm, { usernames: [before.a.username] });
        const id = (await compose()).body.conversation.id;
        const messages = dm + '/' + id + '/messages';
        const text = 'Hi @' + before.a.username;
        const sent = await api(peer, messages, { message: text });
        const mention = [{ username: before.a.username, subject_id: a.subject_id }];
        assert.deepEqual(sent.body.message.mentions, mention);
        const server = (await api(peer, 'chat/servers', { name: 'Proof Room' })).body.server.slug;
        const path = 'chat/servers/' + server;
        const room = 'chat/rooms/' + (await api(peer, path)).body.channels[0].room + '/messages';
        for (const member of [a, b]) assert.equal((await api(member, path + '/join', {})).status, 200);
        const published = await api(peer, room, { message: text });
        assert.deepEqual(published.body.message.mentions, mention);
        const timeout = () => api(peer, room, { message: '/timeout ' + before.a.username + ' 300' });
        assert.equal((await timeout()).status, 200);
        h.netFriends.names.set(a.subject_id, held.a); // local projection still says A owns the old name
        assert.equal((await compose()).status, 400);
        assert.equal((await timeout()).status, 404);
        await project(a, after.a);
        await project(b, after.b);
        source.reset();
        assert.equal((await api(a, messages)).status, 200);
        assert.ok([403, 404].includes((await api(b, messages)).status));
        assert.deepEqual((await api(peer, messages)).body.messages[0].mentions, mention);
        assert.deepEqual((await api(peer, room)).body.messages[0].mentions, mention);
        assert.equal((await api(peer, dm, { subject_ids: [a.subject_id] })).body.conversation.id, id);
        assert.equal((await api(a, room, { message: 'still timed out' })).status, 403);
        assert.equal((await api(b, room, { message: 'not timed out' })).status, 201);
        const rendered = await fetch(h.base + '/messages/' + id, { headers: { Cookie: 'ov_token=' + peer.token } });
        assert.equal(rendered.status, 200);
        const html = await rendered.text();
        assert.ok(html.includes('href="https://openvibe.network/u/' + a.subject_id + '"'));
        assert.ok(!html.includes('href="https://openvibe.network/u/' + b.subject_id + '"'));
        assert.deepEqual((await api(peer, room, { message: text })).body.message.mentions,
            [{ username: before.a.username, subject_id: b.subject_id }], 'fresh text deliberately addresses the current owner');
        // Lose the local loopback authority, not the real Network or a test shared with other workers.
        source.reset();
        h.network.close();
        h.network.closeAllConnections();
        assert.deepEqual((await api(peer, room, { message: text })).body.message.mentions || [], []);
        assert.equal((await compose()).status, 400);
        assert.equal((await timeout()).status, 404);
        assert.deepEqual((await h.db.all('SELECT target_user_id FROM moderation_actions WHERE action_type = ?', ['server_timeout']))
            .map(row => row.target_user_id), [a.id]);
        assert.equal((await h.db.all('SELECT id FROM dm_conversations')).length, 1);
        await local('Chat', h.db.getDb(), { before, after }, { dm: sent.body.message.id, room: published.body.message.id,
            moderation: (await h.db.get("SELECT id FROM moderation_actions WHERE action_type = 'server_timeout'")).id });
    } finally { await h.close(); }
};
