'use strict';
// Can mail reach this address? Asked before an address is saved: at signup, by the profile's Email and by Email
// addresses (server/identity/emails.js). 90 days to 12-31: 2,498 failed emails, 16 signups at names kept for examples.
//   - the form: one @, a name before it, a host with a dot after it, at most 254 characters;
//   - names kept for examples and tests (RFC 2606, RFC 6761) take no mail: refused;
//   - a domain that takes no mail (no MX and no A/AAAA, or a null MX) is refused. DNS is asked with a 2 s limit and the
//     answer kept a day per domain; no answer lets the address through, so a slow DNS never keeps anybody out;
//   - a near miss of a big provider is saved as typed, with a suggestion the page offers with one press.
// A throwaway address that takes mail is fine: people may stay unknown here.
const dns = require('dns').promises;
const { createCache } = require('openvibe-sdk/cache');

const FORM = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RESERVED = /(^|\.)(example\.(com|org|net)|test|invalid|localhost|example)$/;
const LIMIT_MS = 2000;
const DAY_SEC = 24 * 60 * 60;
// The usual slips at the providers most people use; a short list, not a guess at every domain.
const NEAR = {
    'gmail.com': ['gmial.com', 'gmai.com', 'gamil.com', 'gmal.com', 'gnail.com', 'gmaill.com', 'gmail.co', 'gmail.con', 'gmail.cm'],
    'hotmail.com': ['hotmial.com', 'hotmai.com', 'hotmal.com', 'hotmil.com', 'hotmail.co', 'hotmail.con'],
    'yahoo.com': ['yaho.com', 'yahooo.com', 'yhoo.com', 'yahoo.con'],
    'outlook.com': ['outlok.com', 'outloo.com', 'outlook.con'],
    'icloud.com': ['iclod.com', 'icoud.com', 'icloud.con'],
};
const MEANT = Object.fromEntries(Object.entries(NEAR).flatMap(([right, slips]) => slips.map((slip) => [slip, right])));

const fresh = () => createCache({ namespace: 'mail-domains', ttlSec: DAY_SEC, memoryMax: 5000, log: { warn() {} } });
let domains = fresh();
// Tests bring a stand-in resolver; a test that brings none never asks the real DNS (its answer is "no answer").
let resolver = process.env.NODE_ENV === 'test' ? null : new dns.Resolver({ timeout: LIMIT_MS, tries: 1 });
const useResolver = (standIn) => { resolver = standIn; domains = fresh(); };

// EBADNAME: DNS cannot even ask about the name (an empty or over-long label), so no mail can arrive there either.
const NO_SUCH = new Set(['ENOTFOUND', 'ENODATA', 'ENODOMAIN', 'NXDOMAIN', 'EBADNAME']);
/** true: the domain takes mail; false: it cannot; undefined: DNS did not say in time (kept for nobody). */
async function ask(domain) {
    if (!resolver) return undefined;
    const records = (kind) => resolver[kind](domain).then((r) => r || [], (err) => (NO_SUCH.has(err && err.code) ? [] : Promise.reject(err)));
    const answer = (async () => {
        const mx = await records('resolveMx');
        // A null MX (RFC 7505: one record, exchange ".") says the domain takes no mail.
        if (mx.length) return mx.some((r) => r && r.exchange && r.exchange !== '.');
        const [a, aaaa] = await Promise.all([records('resolve4'), records('resolve6')]);
        return a.length > 0 || aaaa.length > 0;
    })().catch(() => undefined);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, LIMIT_MS, undefined); });
    try { return await Promise.race([answer, late]); } finally { clearTimeout(timer); }
}
const takesMail = (domain) => domains.getOrSet(domain, DAY_SEC, () => ask(domain));

/**
 * @param {string} raw the address as typed
 * @returns {Promise<{ok: true, email: string, suggestion?: string} | {ok: false, code: string, error: string}>}
 */
async function check(raw) {
    const email = String(raw || '').trim();
    if (email.length > 254 || !FORM.test(email)) return { ok: false, code: 'email.form', error: 'That email address does not look valid.' };
    const at = email.lastIndexOf('@');
    const domain = email.slice(at + 1).toLowerCase().replace(/\.$/, '');
    // A host is labels of 1 to 63 characters (RFC 1035): gmail..com or .gmail.com is a slip DNS refuses to ask about.
    if (domain.length > 253 || !domain.split('.').every((label) => label.length >= 1 && label.length <= 63)) return { ok: false, code: 'email.form', error: 'That email address does not look valid.' };
    if (RESERVED.test(domain) || domain === 'localhost') return { ok: false, code: 'email.reserved', error: `No mail arrives at ${domain}: it is a name kept for examples.` };
    if (MEANT[domain]) return { ok: true, email, suggestion: `${email.slice(0, at)}@${MEANT[domain]}` };
    if (await takesMail(domain) === false) return { ok: false, code: 'email.no_mail', error: `No mail can arrive at ${domain}. Check the spelling.` };
    return { ok: true, email };
}

module.exports = { check, useResolver, LIMIT_MS };
