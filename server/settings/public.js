'use strict';
/**
 * GET /api/v1/settings/public: the site settings that are public by design (server/admin/site-config.js PUBLIC_KEYS),
 * for other OpenVibe sites to read without a token. Today OpenVibe.Help reads help_answers_alias, the second address it
 * sends to /citation-needed (12-17). Nothing secret or internal is ever in it.
 */
const express = require('express');

const KEYS = ['platform_name', 'registration_open', 'default_theme', 'help_answers_alias'];
const ALIAS = /^[a-z0-9][a-z0-9-]{0,79}$/;

function createPublicSettings({ db }) {
    const r = express.Router();
    r.get('/api/v1/settings/public', async (_req, res) => {
        const out = {};
        for (const k of KEYS) {
            let v = null;
            try { v = await db.getSetting(k); } catch { v = null; }
            out[k] = v == null ? null : v;
        }
        const alias = String(out.help_answers_alias || '').trim().replace(/^\/+/, '').toLowerCase();
        out.help_answers_alias = ALIAS.test(alias) ? alias : '';
        res.set('Cache-Control', 'public, max-age=60').json({ settings: out });
    });
    return r;
}

module.exports = { createPublicSettings, KEYS };
