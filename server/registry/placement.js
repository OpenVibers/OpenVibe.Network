'use strict';
/**
 * A person's choice of machines (the owner, 12-13: "people can choose (by default as well) to only run on official
 * OpenVibe hardware"), for Your machines: Run's GET / PUT /api/v1/me/placement, with the person's own token. Run keeps
 * the choice and places by it (OpenVibe.Run server/placement-choices.js); Network keeps nothing.
 */
const express = require('express');

function placementRouter({ config, fetchImpl = globalThis.fetch }) {
    const r = express.Router();
    const base = () => String((config.services && config.services.run && config.services.run.internalUrl) || 'http://127.0.0.1:4920').replace(/\/+$/, '');
    const relay = (method) => async (req, res) => {
        if (!req.token) return res.status(401).json({ error: 'Sign in to choose your machines.', code: 'auth.required' });
        try {
            const up = await fetchImpl(`${base()}/api/v1/me/placement`, {
                method, signal: AbortSignal.timeout(8000), redirect: 'error',
                headers: { authorization: `Bearer ${req.token}`, accept: 'application/json', ...(method === 'PUT' ? { 'content-type': 'application/json' } : {}) },
                ...(method === 'PUT' ? { body: JSON.stringify({ community: req.body && req.body.community }) } : {}),
            });
            const text = await up.text();
            res.status(up.status).type('application/json').set('Cache-Control', 'no-store').send(text || '{}');
        } catch {
            res.status(503).json({ error: 'OpenVibe.Run did not answer. Try again in a moment.', code: 'run.unavailable' });
        }
    };
    r.get('/', relay('GET'));
    r.put('/', express.json({ limit: '2kb' }), relay('PUT'));
    return r;
}

module.exports = { placementRouter };
