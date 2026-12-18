'use strict';
/**
 * GET /api/v1/settings/public: a small, fixed projection for other OpenVibe sites.
 * Read the plaintext site-setting rows only; the general getter also reads managed secrets.
 */
const express = require('express');
const siteConfig = require('../admin/site-config');
const { KEY, canonicalAlias } = require('./help-alias');

const TYPES = Object.freeze({ platform_name: 'string', registration_open: 'boolean', default_theme: 'string', [KEY]: 'string' });
const KEYS = Object.freeze(Object.keys(TYPES));

function createPublicSettings({ db, isPublic = (key) => siteConfig.isPublicSetting(db, key) }) {
    const r = express.Router();
    r.get('/api/v1/settings/public', async (_req, res) => {
        try {
            const eligible = KEYS.filter(isPublic);
            const settings = { platform_name: null, registration_open: null, default_theme: null, [KEY]: '' };
            if (eligible.length) {
                const values = await db.prepare('SELECT key, value, type FROM site_settings WHERE key IN (' +
                    eligible.map(() => '?').join(', ') + ") AND type <> 'secret'").all(...eligible);
                for (const { key, value, type } of values) {
                    // The journal's classification could change while the database read is in flight.
                    if (!eligible.includes(key) || !isPublic(key) || type !== TYPES[key] || typeof value !== 'string') continue;
                    if (key === KEY) settings[key] = canonicalAlias(value) ?? '';
                    else if (type === 'boolean') settings[key] = value === 'true' ? true : value === 'false' ? false : null;
                    else settings[key] = value;
                }
            }
            res.set('Cache-Control', 'public, max-age=60').json({ settings });
        } catch {
            // A transient failure must not be cached as an explicit removal of the alias.
            res.set('Cache-Control', 'no-store').status(503).json({ error: 'Public settings are temporarily unavailable.' });
        }
    });
    return r;
}

module.exports = { createPublicSettings };
