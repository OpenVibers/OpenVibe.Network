'use strict';
/**
 * Nostr for Linked Services by a code (server/identity/code-links.js): the profile event (kind 0) of one public key,
 * from a relay, signed by that key.
 *
 * https://github.com/nostr-protocol/nips/blob/master/01.md (read 2027-01-01): a client sends
 * ["REQ", <id>, {kinds: [0], authors: [<pubkey>], limit: 1}] over a WebSocket and gets ["EVENT", <id>, <event>]
 * until ["EOSE", <id>]; the event id is the sha256 of [0, pubkey, created_at, kind, tags, content] as JSON, and sig
 * the BIP-340 signature of that id (server/identity/schnorr.js). A relay is anybody's server, so an event counts only
 * when its id and signature hold: a relay cannot speak for a key it does not hold.
 *
 * The WebSocket is the smallest client RFC 6455 allows (text frames, masked, no extensions), on the socket of the
 * connect egress guard (public addresses only, a timeout), with at most 256 KB read.
 */
const crypto = require('crypto');
const egress = require('../connect/egress');
const schnorr = require('./schnorr');

const MAX_BYTES = 256 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC11B65';
const HEX64 = /^[0-9a-f]{64}$/;

/** A relay address a person's nostr.json named → { host, path }, or null: wss only, a plain name, no port. */
function relayOf(input, hostRe) {
    let u;
    try { u = new URL(String(input || '').trim()); } catch { return null; }
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'wss:' || u.username || u.password || u.port || !hostRe.test(host)) return null;
    return { host, path: (u.pathname || '/') + u.search };
}

function frame(text) {
    const data = Buffer.from(text, 'utf8'), mask = crypto.randomBytes(4);
    const head = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length])
        : data.length < 65536 ? Buffer.from([0x81, 0x80 | 126, data.length >> 8, data.length & 255]) : null;
    if (!head) throw new Error('frame too large');
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    return Buffer.concat([head, mask, data]);
}

/** Reads server frames from `buf` → { messages, rest, closed }. A masked or oversized frame ends it. */
function unframe(buf, partial) {
    const messages = [];
    for (;;) {
        if (buf.length < 2) return { messages, rest: buf };
        const fin = buf[0] & 0x80, op = buf[0] & 0x0f;
        if (buf[1] & 0x80) throw new Error('a server frame is never masked');
        let len = buf[1] & 0x7f, at = 2;
        if (len === 126) { if (buf.length < 4) return { messages, rest: buf }; len = buf.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buf.length < 10) return { messages, rest: buf }; if (buf.readUInt32BE(2)) throw new Error('frame too large'); len = buf.readUInt32BE(6); at = 10; }
        if (len > MAX_BYTES) throw new Error('frame too large');
        if (buf.length < at + len) return { messages, rest: buf };
        const body = buf.subarray(at, at + len);
        buf = buf.subarray(at + len);
        if (op === 0x8) return { messages, rest: buf, closed: true };
        if (op === 0x1 || op === 0x0) {
            partial.push(body);
            if (fin) { messages.push(Buffer.concat(partial.splice(0)).toString('utf8')); }
        }
        // Ping and pong are let be: the talk lasts a few seconds.
    }
}

/**
 * Asks one relay for the newest profile event of `pubkey`. → the events it sent for the subscription (unchecked).
 * Ends at EOSE, a close, the time limit or 256 KB.
 */
async function ask(relay, pubkey, { timeoutMs = 6000, connect = {} } = {}) {
    const key = crypto.randomBytes(16).toString('base64');
    const { res, socket, head } = await egress.upgrade({ apiHost: relay.host }, {
        path: relay.path, timeoutMs, ...connect,
        headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': key,
            'user-agent': 'OpenVibe.Network profile check (+https://openvibe.network)' },
    });
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    if (res.headers['sec-websocket-accept'] !== accept) { socket.destroy(); throw new Error('not a WebSocket answer'); }
    const sub = `ov${crypto.randomBytes(4).toString('hex')}`;
    return new Promise((resolve, reject) => {
        const events = [], partial = [];
        let buf = Buffer.alloc(0), read = 0, done = false;
        const end = (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { socket.end(frame(JSON.stringify(['CLOSE', sub]))); } catch { /* already gone */ }
            socket.destroy();
            return err ? reject(err) : resolve(events);
        };
        const timer = setTimeout(() => end(events.length ? null : new Error('the relay did not answer in time')), timeoutMs);
        const take = (chunk) => {
            read += chunk.length;
            if (read > MAX_BYTES) return end(new Error('the relay answered more than 256 KB'));
            let out;
            try { out = unframe(Buffer.concat([buf, chunk]), partial); } catch (e) { return end(e); }
            buf = out.rest;
            for (const m of out.messages) {
                let msg;
                try { msg = JSON.parse(m); } catch { continue; }
                if (!Array.isArray(msg) || msg[1] !== sub) continue;
                if (msg[0] === 'EVENT') events.push(msg[2]);
                if (msg[0] === 'EOSE' || msg[0] === 'CLOSED') return end();
            }
            if (out.closed) return end();
        };
        socket.on('data', take);
        socket.on('error', (e) => end(e));
        socket.on('close', () => end());
        socket.write(frame(JSON.stringify(['REQ', sub, { kinds: [0], authors: [pubkey], limit: 1 }])));
        if (head && head.length) take(head);
    });
}

/** The event is what NIP-01 says and is signed by `pubkey`: its id is its own hash and the signature holds. */
function signedBy(ev, pubkey) {
    if (!ev || typeof ev !== 'object' || ev.pubkey !== pubkey || ev.kind !== 0 || typeof ev.content !== 'string'
        || !Number.isSafeInteger(ev.created_at) || !Array.isArray(ev.tags) || !HEX64.test(String(ev.id)) || !/^[0-9a-f]{128}$/.test(String(ev.sig))) return false;
    if (!ev.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))) return false;
    const id = crypto.createHash('sha256').update(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])).digest('hex');
    return id === ev.id && schnorr.verify(pubkey, Buffer.from(id, 'hex'), ev.sig);
}

/**
 * The newest signed profile of `pubkey` among the relays (asked together, at most three) → { about, website, name }
 * as the person wrote them, or null when none has one. Relays that fail count as not having it.
 */
async function profileOf(relays, pubkey, { relay = ask } = {}) {
    const answers = await Promise.allSettled(relays.slice(0, 3).map((r) => relay(r, pubkey)));
    const events = answers.flatMap((a) => (a.status === 'fulfilled' && Array.isArray(a.value) ? a.value : [])).filter((ev) => signedBy(ev, pubkey));
    if (!events.length) {
        if (answers.every((a) => a.status === 'rejected')) throw new Error('no relay answered');
        return null;
    }
    const newest = events.sort((a, b) => b.created_at - a.created_at)[0];
    let meta;
    try { meta = JSON.parse(newest.content); } catch { return null; }
    const str = (v) => (typeof v === 'string' ? v : '');
    return meta && typeof meta === 'object' ? { about: str(meta.about), website: str(meta.website), name: str(meta.name) } : null;
}

module.exports = { ask, profileOf, signedBy, relayOf, frame, unframe, HEX64 };
