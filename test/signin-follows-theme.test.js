'use strict';
// The sign-in wears the person's theme (12-09, Codex's light-theme phone walk: UI note #435, under a light theme the
// sign-in and the account chooser stayed #0d0d14 with a #16161f card; UI note #436, placeholders 2.13:1 and field
// edges 1.28:1):
//   - the page as served carries openvibe-shared's look-boot before the stylesheet, and the theme loader;
//   - login.css's short names follow the theme's, today's colours as the fallback;
//   - placeholders are --text-muted and the field edge is drawn from it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { render } = require('../server/auth/providers/page');

const file = fs.readFileSync(path.join(__dirname, '..', 'public', 'login.html'), 'utf8');
const served = render(file, []);
assert.ok(!served.includes('<!--ov:look-boot-->'), 'the marker is filled when the page is served');
const boot = served.indexOf(require('../server/shared-rev').firstPaintUrls()?.[1] || 'ov_paint'), css = served.indexOf('/css/login.css');
assert.ok(boot > 0 && boot < css, 'look-boot paints the look before the stylesheet');
assert.match(file, /<script src="\/shared\/theme-loader\.js" defer><\/script>\n<\/body>/, 'the theme loader keeps it in step');

const loginCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'login.css'), 'utf8');
assert.match(loginCss, /--bg:var\(--bg-primary,#0d0d14\);/, 'the page background follows the theme');
assert.match(loginCss, /--text:var\(--text-primary,#e0e0e0\);/, 'the page text follows the theme');
assert.match(loginCss, /\.field input::placeholder\{color:var\(--text-muted\)\}/, 'placeholders in --text-muted');
assert.match(loginCss, /border:1px solid color-mix\(in srgb,var\(--text-muted\) 85%,var\(--bg-input\)\);/, 'a field edge you can see');
console.log('signin-follows-theme: the sign-in wears the person\'s theme, readable placeholders and edges: passed');
