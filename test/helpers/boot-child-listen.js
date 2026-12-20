'use strict';

// This preload is only used by the child-boot harness. The private IPC channel
// ties readiness to this particular child instead of whoever serves /api/health.
const express = require('express');
const listen = express.application.listen;
express.application.listen = function (...args) {
    const server = listen.apply(this, args);
    server.once('listening', () => {
        if (process.connected) process.send({ type: 'network-test-listening', port: server.address()?.port });
    });
    return server;
};
