'use strict';
// Setup's sign-in Test proves the client id and secret, not only that the provider is up (12-06): a token request with a
// code that cannot exist; "invalid_client" means wrong keys, an answer about the code means right ones.
const assert = require('node:assert/strict');
const { checkClient } = require('../server/auth/providers/internal');

const answer = (status, body) => async (url, init) => {
    answer.last = { url: String(url), init };
    return new Response(JSON.stringify(body), { status });
};

(async () => {
    const gh = { id: 'github', name: 'GitHub', kind: 'oauth2', token: 'https://github.com/login/oauth/access_token' };
    const vals = { client_id: 'Iv1.idsentinel', client_secret: 'secret-sentinel' };
    const base = 'https://openvibe.network';
    let r = await checkClient(answer(200, { error: 'bad_verification_code' }), gh, gh.token, vals, base);
    assert.equal(r.ok, true, r.message);
    assert.equal(answer.last.url, gh.token);
    assert.match(String(answer.last.init.body), /code=openvibe-setup-check-not-a-code/);
    assert.match(String(answer.last.init.body), /redirect_uri=https%3A%2F%2Fopenvibe.network%2Fapi%2Fauth%2Fconnect%2Fgithub%2Fcallback/);
    r = await checkClient(answer(200, { error: 'incorrect_client_credentials' }), gh, gh.token, vals, base);
    assert.equal(r.ok, false);
    assert.ok(!r.message.includes('secret-sentinel') && !r.message.includes('idsentinel'), 'no key in the message');

    const google = { id: 'google', name: 'Google', kind: 'oidc' };
    assert.equal((await checkClient(answer(400, { error: 'invalid_grant', error_description: 'Malformed auth code.' }), google, 'https://oauth2.googleapis.com/token', vals, base)).ok, true);
    assert.equal((await checkClient(answer(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' }), google, 'https://oauth2.googleapis.com/token', vals, base)).ok, false);

    const twitch = { id: 'twitch', name: 'Twitch', kind: 'oidc' };
    assert.equal((await checkClient(answer(400, { status: 400, message: 'Invalid authorization code' }), twitch, 'https://id.twitch.tv/oauth2/token', vals, base)).ok, true);
    assert.equal((await checkClient(answer(403, { status: 403, message: 'invalid client secret' }), twitch, 'https://id.twitch.tv/oauth2/token', vals, base)).ok, false);

    const discord = { id: 'discord', name: 'Discord', kind: 'oidc', authMethod: 'client_secret_basic' };
    assert.equal((await checkClient(answer(400, { error: 'invalid_grant', error_description: 'Invalid "code" in request.' }), discord, 'https://discord.com/api/oauth2/token', vals, base)).ok, true);
    assert.match(answer.last.init.headers.authorization, /^Basic /, 'client_secret_basic sends the keys in the header');
    assert.ok(!String(answer.last.init.body).includes('client_secret'), 'and not in the form');

    // Kick answers a made-up code with an empty 400, right keys or not: its own preset asks for an app token instead
    const kick = require('../server/auth/providers/presets').BY_ID.get('kick');
    const good = await checkClient(answer(200, { access_token: 'app-token-sentinel', token_type: 'Bearer', expires_in: 100 }), kick, kick.token, vals, base);
    assert.equal(good.ok, true);
    assert.ok(!good.message.includes('sentinel'), 'neither the keys nor the token are in the answer');
    const form = new URLSearchParams(String(answer.last.init.body));
    assert.deepEqual([form.get('grant_type'), form.has('code'), form.has('redirect_uri')], ['client_credentials', false, false]);
    assert.equal((await checkClient(answer(401, { error: 'invalid_client', error_description: 'Client authentication failed' }), kick, kick.token, vals, base)).ok, false);
    assert.equal((await checkClient(answer(400, {}), kick, kick.token, vals, base)).ok, false, 'an empty 400 proves nothing');

    // X requires PKCE: without a verifier it answers "Missing required parameter [code_verifier]" whatever the keys (12-07).
    // The check sends one, so X's answer is about the keys (invalid_client) or the made-up code (the keys are right).
    const x = require('../server/auth/providers/presets').BY_ID.get('x');
    r = await checkClient(answer(400, { error: 'invalid_request', error_description: 'Value passed for the authorization code was invalid.' }), x, x.token, vals, base);
    assert.equal(r.ok, true, r.message);
    assert.match(answer.last.init.headers.authorization || '', /^Basic /, 'X with a secret: the keys go in the Basic header (12-07: in the form X said unauthorized_client)');
    const xf = new URLSearchParams(String(answer.last.init.body));
    assert.ok(!xf.has('client_secret'), 'and the secret is not in the form');
    assert.ok((xf.get('code_verifier') || '').length >= 43, 'a PKCE provider gets a code_verifier of at least 43 characters');
    assert.equal((await checkClient(answer(400, { error: 'invalid_client', error_description: 'Value passed for the client id was invalid.' }), x, x.token, vals, base)).ok, false);
    assert.equal((await checkClient(answer(400, { error: 'invalid_request', error_description: 'Missing required parameter [code_verifier].' }), x, x.token, vals, base)).ok, false, 'a missing verifier proves nothing');
    await checkClient(answer(200, { error: 'bad_verification_code' }), gh, gh.token, vals, base);
    assert.ok(!new URLSearchParams(String(answer.last.init.body)).has('code_verifier'), 'no verifier for a provider without PKCE');

    // an unknown answer is not a pass; no secret or no https endpoint means no check (the reachability answer stands)
    assert.equal((await checkClient(answer(500, {}), google, 'https://oauth2.googleapis.com/token', vals, base)).ok, false);
    assert.equal(await checkClient(answer(200, {}), google, 'https://oauth2.googleapis.com/token', { client_id: 'x' }, base), null);
    assert.equal(await checkClient(answer(200, {}), google, 'http://insecure.example/token', vals, base), null);
    console.log('sign-in client check: wrong keys refused, right keys accepted, nothing granted: passed');
})().catch((e) => { console.error(e); process.exit(1); });
