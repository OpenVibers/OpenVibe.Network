'use strict';
// One bio on openvibe.my (ask 152 §4): Edit Profile's Bio is the only one (Your public page had a second field for the
// same words). It shows what the public page shows (its own bio, or else the profile's), and a save sends it as both
// only when it was changed here, so a longer bio from before stays as it is while the colour or a switch is saved.
// Your public page's Save no longer sends a bio. The main address is saved from Email addresses, never from here.
//   node test/my-one-bio.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const profile = read('public/js/my/profile.js');
const fnSource = (src, name) => {
    const at = src.indexOf(`function ${name}(`);
    assert.ok(at >= 0, `${name} exists`);
    let depth = 0;
    for (let i = src.indexOf('{', at); i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
};
const handlerOf = (marker) => { const from = profile.indexOf(marker); assert.ok(from >= 0, marker); return profile.slice(from, profile.indexOf('\n});\n', from) + 5); };

(async () => {
    const { document } = parseHTML(read('public/my.html'));
    const sent = [];
    const ctx = vm.createContext({
        document, console, JSON, String, Number, Object, Array,
        isAnonSession: () => false, alert() {}, confirm: () => false, renderHeader() {}, mergeProfileResponse() {}, renderUsernameLinks() {},
        loadFeaturedChoices() {}, DEFAULT_EMAIL_HINT: 'x', myPageAccount: { userId: '7' }, currentUser: { id: 7, email: 'ann@example.com' },
        apiFetch: async (p, o) => { sent.push([p, JSON.parse(o.body)]); return { user: {} }; },
    });
    vm.runInContext(`${fnSource(profile, 'renderProfile')}\n${handlerOf("document.getElementById('profile-form').addEventListener('submit'")}\nthis.renderProfile = renderProfile;`, ctx);
    const form = document.getElementById('profile-form');
    const save = async () => { form.dispatchEvent(new document.defaultView.Event('submit')); await new Promise((r) => setImmediate(r)); };
    const bio = document.getElementById('pf-bio');

    // The field shows the public page's bio (its own first), the one the page shows.
    const longOld = 'x'.repeat(400);
    ctx.renderProfile({ id: 7, username: 'ann', bio: longOld, public_page_bio: '', email: 'ann@example.com' });
    assert.strictEqual(bio.value, longOld, 'no page bio of its own: the profile\'s');
    ctx.renderProfile({ id: 7, username: 'ann', bio: longOld, public_page_bio: 'Streams on Fridays', email: 'ann@example.com' });
    assert.strictEqual(bio.value, 'Streams on Fridays', 'the page\'s own, as the page shows it');
    assert.strictEqual(bio.getAttribute('maxlength'), '280', 'as long as the page shows');

    // A colour change leaves the bio alone; a changed bio goes as both; no address is ever sent from here.
    document.getElementById('pf-color').value = '#112233';
    await save();
    assert.strictEqual(sent.length, 1);
    assert.ok(!('bio' in sent[0][1]) && !('public_page_bio' in sent[0][1]) && !('email' in sent[0][1]), `untouched: no bio, no address ${JSON.stringify(sent[0][1])}`);
    bio.value = '  Streams on Fridays and Sundays ';
    await save();
    assert.deepStrictEqual([sent[1][1].bio, sent[1][1].public_page_bio], ['Streams on Fridays and Sundays', 'Streams on Fridays and Sundays'], 'one bio, saved as both');
    assert.ok(!('email' in sent[1][1]));
    await save();
    assert.ok(!('bio' in sent[2][1]), 'saved once, it is the one kept: the next save leaves it');

    // Your public page's Save sends its links and places, not a bio.
    const pageSave = profile.slice(profile.indexOf("save.addEventListener('click', async () => {"), profile.indexOf('save.disabled = false;', profile.indexOf("save.addEventListener('click', async () => {")));
    assert.ok(pageSave.includes('public_page_links: links') && !pageSave.includes('public_page_bio'), 'the public page sends no second bio');
    assert.ok(!read('public/my.html').includes('id="public-page-bio"'), 'and has no field for it');
    console.log('my-one-bio: one bio, saved as both when changed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
