'use strict';

// This test-only preload is also loaded into spun-up HTTP fixtures. At the actual
// connection boundary (fetch/undici, https, Discord, WebSocket), never dial a public
// host, regardless of config, env vars, seeded settings or missed provider mocks.
const { Socket } = require('node:net');
const originalConnect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if ((typeof options === 'object' && options?.path)
        || (typeof options === 'string' && !/^\d+$/.test(options))) {
        return originalConnect.apply(this, args); // Unix sockets stay local.
    }
    const host = String(typeof options === 'object' ? options?.host || options?.hostname || 'localhost'
        : typeof args[1] === 'string' ? args[1] : 'localhost').replace(/^\[|\]$/g, '');
    const port = typeof options === 'object' ? options?.port : options;
    const log = process.env.OV_CONNECT_LOG;
    if (log) { try { require('node:fs').appendFileSync(log, host + ' ' + port + '\n'); } catch {} }
    if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return originalConnect.apply(this, args);
    process.nextTick(() => this.destroy(Object.assign(new Error('test: no egress to ' + host), { code: 'ECONNREFUSED' })));
    return this;
};
