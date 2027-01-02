// "Use my public posts for AI training" (GET/PUT /api/v1/me/ai-training; server/identity/ai-training.js). On until the
// person turns it off. The switch shows only a side the server confirmed, as the leaderboard switch does (profile.js):
// until the first read answers, and after a read that failed, it has no side and Try again reads it back. A save is
// settled by its own answer, or by a read back that shows the side asked for; a dropped connection, a timeout or a 5xx
// leaves it unknown, so it is read back. Each save names the account the page showed (expect_subject): one that leaves
// after another tab switched accounts writes nothing. Turning it on names the revision the page saw (if_revision), so a
// late "on" after a newer change is refused and the page reads the switch again. Turning it off always goes.
(() => {
    const input = document.getElementById('ai-training-use');
    const status = document.getElementById('ai-training-status');
    if (!input || !status) return;
    const PATH = '/api/v1/me/ai-training';
    let confirmed = null, revision = null, subject = null, locked = false;
    const say = (text, retry) => {
        const parts = [text];
        if (retry) {
            const again = document.createElement('button');
            again.type = 'button';
            again.className = 'btn btn-outline load-again';
            again.textContent = 'Try again';
            again.addEventListener('click', () => { again.disabled = true; retry(); });
            parts.push(' ', again);
        }
        status.replaceChildren(...parts);
    };
    const show = (answer) => {
        const ok = !!answer && typeof answer.use_for_training === 'boolean' && Number.isSafeInteger(answer.revision);
        confirmed = ok ? answer.use_for_training : null;
        if (ok) { revision = answer.revision; subject = subject || answer.subject; }
        // Its row (Account › Privacy) says the side the server confirmed, as the switch does.
        if (ok && typeof myRowState === 'function') myRowState('data', answer.use_for_training ? 'AI training of your posts: on' : 'AI training of your posts: off');
        input.indeterminate = confirmed === null;
        input.checked = confirmed === true;
        input.dataset.state = confirmed === null ? 'unknown' : (confirmed ? 'on' : 'off');
        input.disabled = confirmed === null || locked;
        return ok;
    };
    const lock = () => { locked = true; show(null); say('You switched accounts in another tab. Reload this page to change this.'); };
    const refused = (err) => !!err && err.status >= 400 && err.status < 500 && err.status !== 408;
    const check = async (wanted) => {
        show(null);
        say(wanted === undefined ? '' : 'Checking whether it saved…');
        let answer = null;
        try { answer = await apiFetch(PATH); } catch (err) {
            if (err && (err.status === 401 || err.status === 403)) return say('Sign in with an account to choose this.');
        }
        if (answer && subject && answer.subject !== subject) return lock();
        if (!show(answer)) { show(null); return say(wanted === undefined ? 'Could not load this setting.' : 'Could not confirm it saved.', () => check(wanted)); }
        if (wanted === undefined || confirmed === wanted) return say(wanted === undefined ? '' : 'Saved.');
        show(null);
        say('Not saved yet.', () => save(wanted, null));
    };
    const save = async (wanted, before) => {
        input.disabled = true;
        say('Saving…');
        let answer;
        try {
            answer = await apiFetch(PATH, { method: 'PUT', body: JSON.stringify({ use_for_training: wanted, expect_subject: subject, ...(Number.isSafeInteger(revision) ? { if_revision: revision } : {}) }) });
        } catch (err) {
            if (err && err.code === 'ai_training.account_changed') return lock();
            if (err && err.code === 'ai_training.stale') { await check(); if (confirmed !== null && !locked) say('This was changed in another tab or on another device. Check it and try again.'); return; }
            if (refused(err) && before !== null) { show({ use_for_training: before, revision }); return say('Could not save. Try again.'); }
            if (refused(err)) { show(null); return say('Could not save.', () => save(wanted, null)); }
            return check(wanted);
        }
        if (!show(answer)) return check(wanted);
        say(confirmed === wanted ? 'Saved.' : 'Not saved. Try again.');
    };
    input.addEventListener('change', () => {
        if (confirmed === null || locked) return show(null);
        save(input.checked, confirmed);
    });
    // It loads with its part (my/core.js MY_PART_SCRIPTS), so this first read is the part's.
    if (typeof window !== 'undefined') window.loadAiTraining = () => check();
    check();
})();
