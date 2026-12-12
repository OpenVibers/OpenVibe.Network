'use strict';
/**
 * Sharing, said plainly where people decide (12-12, the owner: "make sure we're clear, transparent … we are the good
 * guys", after a stream's chat called an opt-in Link feature "residential IP proxying"). The openvibe.link page says
 * Link shares nothing with other people until switched on and that visiting a site never needs it; offering models says
 * it is off, idle-only and labelled; the browsing card says it is for your own agents only. Your machines' "For other
 * people" says each switch needs setup, what each shares (a lent browser's visits use this connection), and links the
 * plain page.
 *
 *   node test/sharing-said-plainly.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const page = require('../server/link/page');
const never = page.NEVER.join(' ');
assert.ok(never.includes('It shares nothing with other people until you switch it on.'));
assert.ok(never.includes('a lent browser’s visits go out through your internet connection'));
assert.ok(never.includes('Visiting an OpenVibe site never needs it: a web page installs nothing and never uses your computer for anyone else.'));
const offer = page.DOES.find((d) => /Offer your models/.test(d.title));
assert.match(offer.body, /^Off until you turn it on\..*only while your machine is idle, only people who chose community computers, and every answer is labelled Community\./);
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'link', 'page.js'), 'utf8');
assert.match(src, /<h3 id="h-browsing">Your usual internet address<\/h3><p>Only for your own agents, never anyone else's\./);
assert.match(src, /<a href="https:\/\/openvibe\.network\/how-it-works">How OpenVibe works<\/a>/);

const panel = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'machines.js'), 'utf8');
assert.match(panel, /Everything here is off until you turn it on, and each needs its setup on this computer first\. Other people never see your files, your screen, your programs or your sign-ins\./);
assert.match(panel, /mcEl\('a', '', \['How sharing works'\], \{ href: 'https:\/\/openvibe\.network\/how-it-works' \}\)/);
assert.strictEqual((panel.match(/Their visits go out through this computer\\u2019s internet connection, so the websites they open see its address\./g) || []).length, 2, 'browsers and desktops both say it');
assert.match(panel, /it sees their prompts, nothing of yours, and each answer is marked Community\./);
// The front door's questions (and its FAQPage data) answer the two a stream's chat asked.
const home = fs.readFileSync(path.join(__dirname, '..', 'server', 'home', 'render.js'), 'utf8');
assert.match(home, /q: 'Does OpenVibe use my computer or my internet connection\?', a: 'Not when you visit\./);
assert.match(home, /q: 'Who runs and pays for OpenVibe\?', a: 'It is an independent, community-oriented open-source project/);
assert.ok(!/run by the people who use it/.test(home), 'no claim the code cannot back');
console.log('sharing said plainly: the Link page and Your machines say what each switch shares');
