'use strict';

// Keep this contract aligned with OpenVibe.Help's alias consumer. One optional slash and
// ASCII case are input conveniences; the stored value is a canonical lowercase segment.
const KEY = 'help_answers_alias';
const RESERVED = new Set([
    'a', 'sites', 'search', 'tickets', 'staff', 'docs', 'updates', 'api', 'internal', 'auth', 'login', 'logout',
    'css', 'js', 'img', 'shared', 'healthz', 'readyz', 'metrics', 'terms', 'privacy', 'dmca', 'refunds', 'contact',
    'how-it-works', 'stats', 'citation-needed', 'openapi.json', 'sitemap.xml', 'robots.txt', 'llms.txt',
    'llms-full.txt', 'feed.xml', 'feed.atom', 'answers.js', 'site-picker.js',
]);

function canonicalAlias(value) {
    if (typeof value !== 'string') return null;
    const input = value.trim();
    if (!input) return '';
    const segment = input.replace(/^\//, '');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/.test(segment)) return null;
    const alias = segment.toLowerCase();
    return RESERVED.has(alias) ? null : alias;
}

module.exports = { KEY, canonicalAlias };
