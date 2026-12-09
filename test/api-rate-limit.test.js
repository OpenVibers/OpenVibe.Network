'use strict';
// The general /api/ limit per address matches nginx's (1,200 a minute since 12-09; 600 before): a person clicking through their account pages
// (each asks ~20 things at once) while other OpenVibe tabs poll their navbar must not be locked out. At 120 the fifth
// account page within 20 s answered 429 (2026-10-17). The sensitive routes keep their stricter limits.
//
//   node test/api-rate-limit.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
assert.ok(src.includes("app.use('/api/', rateLimit({ windowMs: 60_000, max: 1200 }));"), 'general API: 1,200 a minute per address');
assert.ok(src.includes("app.use('/api/auth/', rateLimit({ windowMs: 15 * 60_000, max: 30, skipSuccessfulRequests: true,"), 'failed sign-ins stay at 30 per 15 minutes');
// Asking who you are, or renewing a token, is not a sign-in attempt (12-05: open tabs with run-out tokens answered 401
// on /api/auth/me and locked the owner's phone out of its account page).
assert.ok(src.includes("skip: (req) => req.method === 'GET' || req.method === 'OPTIONS' || req.path === '/refresh' }));"), 'GET /api/auth/me and refresh never count as failed sign-ins');
// The composer's 240 a minute is its own two routes, never all of /api/v1 (12-05).
assert.ok(src.includes("app.use(['/api/v1/me/composer', '/api/v1/mentions'], composerLimit);") && !/app\.use\('\/api\/v1', rateLimit\(/.test(src), "the composer's limit covers only its routes");
// The account page tries a failed read once more before it says it could not load (12-05).
const core = fs.readFileSync(path.join(__dirname, '../public/js/my/core.js'), 'utf8');
assert.ok(/if \(read && \(res\.status === 429 \|\| res\.status >= 500\)\)/.test(core) && core.includes('if (!read || !(e.network || e.retry)) throw e;'), 'account reads retry once on a dropped connection, 429 or 5xx');
assert.ok(src.includes("app.use('/api/v1/link-pairing', rateLimit({ windowMs: 60_000, max: 10 })"), 'pairing stays at 10 a minute');
const conf = fs.readFileSync(path.join(__dirname, '../deploy/nginx/openvibe.network.conf'), 'utf8');
assert.ok(/zone=openvibenetwork_apikey:10m rate=20r\/s/.test(conf), "nginx's /api/ zone is the 20 r/s the app matches");
// A CORS preflight is not counted (12-09, UI #282): nginx's 429 to one has no CORS header and the page said Network error.
assert.ok(/map \$request_method \$openvibenetwork_api_key \{ OPTIONS ""; default \$binary_remote_addr; \}/.test(conf), 'OPTIONS has an empty limit key');
// /oauth/authorize (every site's sign-in and silent check, no password) has its own zone: under the password
// endpoints' 5 a minute it refused 304 sign-ins from 15 visitors on 2026-10-20. Sign-in and registration keep 5.
assert.ok(/zone=openvibenetwork_authorize:10m rate=60r\/m;/.test(conf), 'authorize: 60 a minute per address');
const block = (re) => { const m = re.exec(conf); assert.ok(m, String(re)); return conf.slice(m.index, conf.indexOf('}', m.index)); };
assert.match(block(/location = \/oauth\/authorize \{/), /limit_req zone=openvibenetwork_authorize burst=60 nodelay;/);
assert.match(block(/location = \/oauth\/revoke \{/), /limit_req zone=openvibenetwork_token burst=30 nodelay;/, 'revoke uses the token zone');
const idx = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
assert.match(idx, /\['\/oauth\/authorize', '\/oauth\/token', '\/oauth\/revoke'\], require\('\.\/auth\/oauth-limit'\)\.createOAuthLimiter\(\)/, 'the app limits OAuth per address and client');
const strict = /location ~ (\S+) \{\s*limit_req zone=openvibenetwork_auth burst=5 nodelay;/.exec(conf);
assert.ok(strict && /register\|login/.test(strict[1]) && !/authorize/.test(strict[1]), 'the strict zone covers sign-in and registration, not authorize');
assert.ok(/zone=openvibenetwork_auth:10m rate=5r\/m;/.test(conf));
console.log('api rate limit: all checks passed');
