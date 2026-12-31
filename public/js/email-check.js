'use strict';
// Under an email field, before anything is saved: whether mail can arrive at the address typed (POST
// /api/auth/email-check, server/auth/address-check.js), and the usual spelling of a big provider, taken with one press.
// No answer says nothing: the save checks again, and an empty field is always fine.
window.OpenVibeEmailCheck = (() => {
    // forEmail: the address the answer is about. "Use it" takes the suggestion only while the field still holds that
    // address: once it was edited (or refilled, as after another account's profile is shown) the hint is stale.
    function show(box, input, answer, forEmail) {
        box.replaceChildren();
        const quiet = !answer || (answer.ok && !answer.suggestion);
        box.hidden = quiet;
        box.dataset.state = quiet ? '' : answer.ok ? 'hint' : 'error';
        if (quiet) return;
        if (!answer.ok) { box.textContent = answer.error || 'That email address does not look valid.'; return; }
        const use = document.createElement('button');
        use.type = 'button';
        use.className = 'email-check-use';
        use.textContent = 'Use it';
        use.addEventListener('click', () => {
            if (input.value.trim() === forEmail) input.value = answer.suggestion;
            show(box, input, null); input.focus();
        });
        box.append(`Did you mean ${answer.suggestion}? `, use);
    }
    // The page's own way to ask (the account page may run on openvibe.my and asks openvibe.network through apiFetch).
    const here = async (email) => {
        const res = await fetch('/api/auth/email-check', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin', body: JSON.stringify({ email }) });
        return res.ok ? res.json() : null;
    };
    function attach(input, box, ask = here) {
        if (!input || !box) return { show() {} };
        let asked = null;
        const run = async () => {
            const email = input.value.trim();
            if (email === asked) return;
            asked = email;
            if (!email) return show(box, input, null);
            try {
                const answer = await ask(email);
                if (answer && input.value.trim() === email) show(box, input, answer, email);
            } catch { /* the save checks again */ }
        };
        input.addEventListener('change', run);
        input.addEventListener('blur', run);
        input.addEventListener('input', () => { if (!box.hidden) { asked = null; show(box, input, null); } });
        return { show: (answer) => { asked = input.value.trim(); show(box, input, answer, asked); } };
    }
    return { attach };
})();
