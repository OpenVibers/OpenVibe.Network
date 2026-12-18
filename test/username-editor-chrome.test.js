'use strict';
// Exercise the actual account and staff forms, request code, issuer routes and migrated DB.
// Only identity verification and unrelated account hub modules are replaced by local fixtures.
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('username-editor-chrome: skipped (no Chrome)');
    process.exit(0);
}
process.env.NETWORK_USERNAME_ENABLED = '1';
process.env.NETWORK_USERNAME_COOLDOWN_DAYS = '32';
process.env.NETWORK_USERNAME_RECOVERY_DAYS = '12';
process.env.NETWORK_USERNAME_RESERVATION_DAYS = '87';
const { getDb } = require('../server/db/database');
const routes = require('../server/identity/username-routes');
const { newUserSubjectId } = require('../server/identity/subjects');
const pub = path.join(__dirname, '..', 'public');
const source = file => fs.readFileSync(path.join(pub, file), 'utf8');
const editor = source('my.html').match(/<section class="card" id="username"[\s\S]*?<\/section>/)[0];
const tools = source('admin.html').match(/<template id="username-tools">[\s\S]*?<\/template>/)[0];
const shell = page => `<!doctype html><html lang="en"><head><title>Username settings</title>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <link rel="stylesheet" href="/css/${page}.css"></head><body><main>
    <script src="/js/username-input.js"></script><script src="/js/${page}/core.js"></script>`;
(async () => {
    const db = getDb();
    await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
    await require('../server/identity/username-policy').initializeActivation(db);
    const add = (name, role) => db.prepare(`INSERT INTO users(username, display_name, password_hash, subject_id, role)
        VALUES (?, ?, 'x', ?, ?) RETURNING id, subject_id, username, display_name, role`).get(name.toLowerCase(), name, newUserSubjectId(), role);
    const member = await add('EditorTest', 'user');
    await db.prepare('INSERT INTO username_legacy_display (user_id, legacy_value) VALUES (?, ?)').run(member.id, 'Old Label <strong>fixture</strong>');
    const admin = await add('StaffEditorTest', 'admin');
    const app = express();
    app.locals.db = db;
    app.use(express.json());
    app.use('/css', express.static(path.join(pub, 'css')));
    app.use('/js', express.static(path.join(pub, 'js')));
    app.get('/account/username', (_req, res) => res.send(`${shell('my')}<h1>Account</h1>${editor}
        <script src="/js/my/username.js"></script><script>
        currentUser = ${JSON.stringify(member)};
        localStorage.setItem('openvibe_accounts', JSON.stringify([currentUser]));
        localStorage.setItem('openvibe_active_account', String(currentUser.id));
        function renderHeader() {} function renderUsernameLinks() {} function loadAccounts() {}
        window.records = [];
        document.addEventListener('ov:username-changed', e => records.push(e.detail));
        startUsernameEditor(currentUser);
        </script></main></body></html>`));
    app.get('/admin', (_req, res) => res.send(`${shell('admin')}<h1>Staff</h1>${tools}
        <script src="/js/admin/users.js"></script><script>
        window.confirm = message => { window.prompted = message; return true; };
        window.loadUsers = () => {};
        renameUser('${member.id}', 'EditorTest');
        </script></main></body></html>`));
    const writes = [], checks = [], staff = [];
    let late, staleAuth = false, reject = false;
    const signIn = user => (req, _res, next) => {
        req.user = user;
        req.tokenClaims = { auth_time: staleAuth ? 0 : Math.floor(Date.now() / 1000) };
        next();
    };
    app.use('/api/auth/username', (req, res, next) => {
        if (req.path === '/availability') {
            checks.push(req.query.username);
            if (checks.length === 1) { late = () => res.json({ available: false, kind: 'rename' }); return; }
        } else if (req.method === 'POST' && req.path !== '/notice/dismiss') {
            writes.push({ path: req.path, ...req.body });
            if (reject) return res.status(503).json({ error: 'Check again' });
        }
        next();
    }, routes.personal(signIn(member)));
    const router = express.Router();
    router.use(signIn(admin), (req, _res, next) => { staff.push({ path: req.path, ...req.body }); next(); });
    routes.staff(router);
    app.use('/api/admin', router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    app.locals.config = { jwt: { issuer: base } };
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:1'], tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-username-')) });
    let page;
    try {
        page = await h.openPage(browser, await browser.newContext(), { width: 360, height: 760 });
        const evaluate = code => page.evaluate(code);
        const check = expr => h.eventually(async () => assert.equal(await evaluate(`Boolean(${expr})`), true, expr));
        const click = id => evaluate(`document.getElementById('${id}').click(); 1`);
        const edit = (value, id = 'username-input') => evaluate(`(() => {
            const input = document.getElementById('${id}');
            input.value = ${JSON.stringify(value)};
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return 1;
        })()`);
        await page.goto(base + '/account/username#username', { maxMs: 8000 });
        await check("document.activeElement.id === 'username-input'");
        await check("document.getElementById('username-submit').disabled");
        await check("!document.getElementById('username-migration-notice').hidden");
        await check("document.getElementById('username-migration-copy').textContent.includes('<strong>fixture</strong>')");
        assert.equal(await evaluate("document.getElementById('username-migration-copy').childElementCount"), 0);
        await click('username-migration-dismiss');
        await check("document.getElementById('username-migration-notice').hidden");
        await page.goto(base + '/account/username?notice-reopened=1#username', { maxMs: 8000 });
        await check("document.activeElement.id === 'username-input' && document.getElementById('username-migration-notice').hidden");
        await edit('EditorTest');
        await check("document.getElementById('username-status').textContent.includes('32-day change')");
        await edit('Kevin');
        assert.equal(await evaluate("document.activeElement.getAttribute('aria-invalid')"), 'true');
        await edit('EditorTest ');
        assert.equal(await evaluate("document.activeElement.getAttribute('aria-invalid')"), 'true');
        await edit('EDITORTeST');
        await check("document.getElementById('username-submit').textContent === 'Save capital letters (free)'");
        assert.equal(checks.length, 0, 'no lookups for invalid, no-op or capitalization');
        // A doubtful response: refresh before retry, keep the exact operation key.
        reject = true;
        await click('username-submit');
        await check("!document.getElementById('username-retry').hidden");
        reject = false;
        await click('username-retry');
        await check("!document.getElementById('username-submit').disabled");
        await click('username-submit');
        await check('records.length === 1');
        assert.deepEqual(writes[0], writes[1]);
        assert.equal(writes[0].subject_id, member.subject_id);
        assert.equal(await evaluate('Object.keys(records[0]).sort().join(",")'), 'display_name,identity_version,subject_id,username');
        assert.equal(await evaluate('getActiveAccount().display_name'), 'EDITORTeST');
        // Debounce, then A → B → A. A late unavailable result must not clobber the new A.
        await edit('EditorTestD');
        await edit('EditorTestDev');
        await h.eventually(() => assert.equal(checks.length, 1));
        await edit('SomethingElse');
        await edit('EditorTestDev');
        await check("!document.getElementById('username-submit').disabled");
        late();
        assert.deepEqual(checks, ['EditorTestDev', 'EditorTestDev']);
        await click('username-submit');
        await check("document.activeElement.id === 'username-review-title'");
        const terms = await evaluate("document.getElementById('username-terms').textContent");
        for (const days of [12, 32, 87]) assert.ok(terms.includes(days + ' days'));
        await check('document.documentElement.scrollWidth <= innerWidth');
        assert.equal(writes.length, 2, 'review does not write');
        staleAuth = true;
        await click('username-confirm');
        await check("document.activeElement.id === 'username-reauth'");
        assert.equal(await db.prepare('SELECT username FROM users WHERE id=?').pluck().get(member.id), 'editortest');
        staleAuth = false;
        await edit('EditorTestDev');
        await check("!document.getElementById('username-submit').disabled");
        await click('username-submit');
        await evaluate("document.getElementById('username-confirm').click(); document.getElementById('username-confirm').click(); 1");
        await check('records.length === 2');
        assert.equal(writes.length, 4, 'duplicate click did not duplicate the POST');
        await check("!document.getElementById('username-recover').hidden");
        const before = await evaluate("document.getElementById('username-eligibility').textContent");
        await edit('AnotherHandle');
        await check("document.getElementById('username-submit').disabled");
        await edit('editorTESTDEV');
        await click('username-submit');
        await check('records.length === 3');
        await click('username-recover');
        await check("document.getElementById('username-terms').textContent.includes('one recovery')");
        await click('username-confirm');
        await check('records.length === 4');
        assert.equal(writes.at(-1).path, '/recover');
        assert.ok(!('username' in writes.at(-1)));
        assert.equal(await evaluate('currentUser.display_name'), 'EDITORTeST');
        assert.equal(await evaluate("document.getElementById('username-eligibility').textContent"), before);
        await check("document.getElementById('username-recover').hidden");
        await check("document.getElementById('username-reservations').textContent.includes('editortestdev')");
        await evaluate("localStorage.setItem('openvibe_active_account','999'); 1");
        await edit('Editortest');
        await check("document.getElementById('username-form').hidden && !document.getElementById('username-reservations').textContent");
        await page.goto(base + '/admin', { maxMs: 8000 });
        await click('staff-inspect');
        await check("document.activeElement.id === 'staff-reason'");
        assert.equal(staff.length, 0, 'staff must enter a reason before reading history');
        await edit('Support case 103', 'staff-reason');
        await click('staff-inspect');
        await check("!document.getElementById('staff-details').hidden");
        await check("document.getElementById('staff-history').childElementCount === 2");
        await check("document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth");
        await evaluate("document.getElementById('staff-held').selectedIndex = 1; document.getElementById('staff-held').dispatchEvent(new Event('change')); 1");
        await click('staff-suppress');
        await click('staff-protect');
        await check("document.getElementById('staff-result').textContent.startsWith('Saved')");
        assert.equal(staff.at(-1).username, 'editortestdev');
        assert.equal(staff.at(-1).suppress_redirect, true);
        assert.equal(staff.at(-1).reason, 'Support case 103');
        assert.ok(await db.prepare("SELECT suppress_redirect FROM username_registry WHERE canonical='editortestdev'").pluck().get());
        await edit('CaseResolved', 'staff-name');
        await click('staff-rename');
        await check("document.getElementById('staff-username-title').textContent.includes('CaseResolved')");
        await click('staff-close');
        await check("!document.querySelector('dialog')");
        console.log('username-editor-chrome: private migration notice, mobile form, debounce, race, retries, fresh auth, recovery, account switch and staff actions passed');
    } catch (e) {
        if (page) console.error('Editor status:', await page.evaluate("document.querySelector('#staff-result,#username-status')?.textContent"));
        throw e;
    } finally {
        await browser.close();
        server.close();
    }
})().catch(err => { console.error(err); process.exit(1); });
