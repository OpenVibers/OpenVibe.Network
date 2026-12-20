'use strict';
/**
 * auth.md (plan-agent-web item 07): the agent login instructions, generated from the OIDC
 * discovery document (server/auth/oidc.js `metadata`) so the flows it names can never go stale
 * against the endpoints that answer. Pure and deterministic: the same discovery document always
 * renders the same markdown. Served at /auth.md by oidc.mount.
 */

const list = (xs) => (Array.isArray(xs) && xs.length ? xs.map((x) => `\`${x}\``).join(', ') : 'none');

function buildAuthMd(doc) {
    const d = doc || {};
    const lines = [
        '# Sign in to OpenVibe (for agents)',
        '',
        'OpenVibe accounts are OpenID Connect. Everything an agent needs is derived from the',
        'discovery document at `/.well-known/openid-configuration` on this host; this page is',
        'generated from it, so the endpoints below always match the ones that answer.',
        '',
        `- Issuer: \`${d.issuer || ''}\``,
        `- Authorization endpoint: \`${d.authorization_endpoint || ''}\``,
        `- Token endpoint: \`${d.token_endpoint || ''}\``,
        `- Userinfo endpoint: \`${d.userinfo_endpoint || ''}\``,
        `- JWKS: \`${d.jwks_uri || ''}\``,
        '',
        '## Flows',
        '',
        `- Grant types: ${list(d.grant_types_supported)}`,
        `- Response types: ${list(d.response_types_supported)} (mode ${list(d.response_modes_supported)})`,
        `- Token endpoint auth: ${list(d.token_endpoint_auth_methods_supported)}; PKCE: ${list(d.code_challenge_methods_supported)}`,
        `- ID token signing: ${list(d.id_token_signing_alg_values_supported)}; subject types: ${list(d.subject_types_supported)}`,
        '',
        '## Scopes',
        '',
        list(d.scopes_supported) + '. `openid` adds an ID token to the code grant; developer apps ask',
        'for capability ids instead of profile scopes (see the developer docs).',
        '',
        '## Claims',
        '',
        list(d.claims_supported) + '.',
        '',
        '## Prompt',
        '',
        list(d.prompt_values_supported) + ' — `login_hint` names the account to continue as.',
        '',
    ];
    return lines.join('\n');
}

module.exports = { buildAuthMd };
