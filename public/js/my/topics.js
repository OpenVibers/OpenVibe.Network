/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — /my: the topics a person follows for alerts (Notifications).
   Network keeps the follows (/api/notifications/topic-follows) and sends one notice for each new public item on a
   followed topic, at most `daily` a day per topic, then one summary line. A topic's page links here as
   /my?topic=<slug>#notifications: signed in, a Follow card asks with the shared Follow button and shows the state the
   server holds; in anonymous mode, a sign-in offer. Classic script, global scope (my/core.js's apiFetch, showSection,
   showLoadFailed, isAnonSession; my/security.js's notifAccountToken).
   ═══════════════════════════════════════════════════════════════ */
const TOPIC_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
let _topicFollows = null;   // the server's last answer ({ topics, max, daily }); null before a read or after a failed one

function askedTopic() {
    try {
        const t = String(new URLSearchParams(window.location.search).get('topic') || '').trim().toLowerCase();
        return TOPIC_SLUG.test(t) ? t : null;
    } catch { return null; }
}
const topicToken = () => (typeof notifAccountToken === 'function' ? notifAccountToken() : undefined);
const topicEl = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const topicsRead = () => apiFetch('/api/notifications/topic-follows', { token: topicToken() })
    .then((d) => { if (!d || !Array.isArray(d.topics)) throw new Error('Unexpected answer'); return d; });

async function loadTopicFollows() {
    const asked = askedTopic();
    if (isAnonSession()) { if (asked) offerTopicSignIn(asked); return; }
    const card = document.getElementById('topics-card');
    if (!card) return;
    const status = document.getElementById('topic-status');
    try {
        _topicFollows = await topicsRead();
        status.textContent = '';
    } catch (err) {
        _topicFollows = null;
        showLoadFailed(status, 'the topics you follow', err, () => loadTopicFollows());
    }
    drawTopicFollows();
    if (asked) {
        if (!document.getElementById('sec-notifications')?.classList.contains('active')) showSection('notifications');
        card.scrollIntoView?.({ block: 'start' });
    }
}

function drawTopicFollows() {
    const t = _topicFollows, asked = askedTopic();
    const list = document.getElementById('topic-list');
    const count = document.getElementById('topic-count');
    list.replaceChildren();
    count.textContent = '';
    if (t) {
        document.querySelectorAll('[data-topic-daily]').forEach((e) => { e.textContent = String(t.daily); });
        count.textContent = t.topics.length ? `${t.topics.length} of ${t.max} topics.` : 'You follow no topics yet.';
        for (const topic of t.topics) {
            const stop = topicEl('button', 'btn btn-outline topic-stop', 'Stop');
            stop.type = 'button';
            stop.setAttribute('aria-label', `Stop following ${topic}`);
            stop.addEventListener('click', () => setTopicFollow(topic, false, stop));
            const row = topicEl('li', 'topic-row');
            row.append(topicEl('span', 'topic-name', topic), stop);
            list.append(row);
        }
    }
    const ask = document.getElementById('topic-ask');
    ask.hidden = !asked;
    ask.replaceChildren();
    if (!asked) return;
    const on = !!t && t.topics.includes(asked);
    // The shared Follow button (openvibe-shared ov-small-actions.css: .openvibe-usercard-actions [data-act="follow"]).
    const follow = topicEl('button', '', on ? 'Following' : 'Follow');
    follow.type = 'button';
    follow.setAttribute('data-act', 'follow');
    follow.setAttribute('data-ov-small-action', on ? 'following' : 'follow');
    follow.setAttribute('aria-pressed', on ? 'true' : 'false');
    follow.setAttribute('aria-label', `${on ? 'Following' : 'Follow'} ${asked}`);
    follow.disabled = !t;
    follow.addEventListener('click', () => setTopicFollow(asked, !on, follow));
    ask.append(topicEl('span', 'topic-ask-name', asked), follow);
}

async function setTopicFollow(topic, on, button) {
    const status = document.getElementById('topic-status');
    const wasAsk = button.getAttribute('data-act') === 'follow';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    const done = on ? `You follow ${topic}.` : `You stopped following ${topic}.`;
    try {
        const data = await apiFetch('/api/notifications/topic-follows', { method: on ? 'POST' : 'DELETE', token: topicToken(), body: JSON.stringify({ topic }) });
        if (!data || !Array.isArray(data.topics)) throw new Error('Unexpected answer');
        _topicFollows = data;
        status.textContent = done;
    } catch (err) {
        // A refusal says why (the topic limit); anything else is read back, so the page shows what the server holds.
        let held = null;
        try { held = await topicsRead(); _topicFollows = held; } catch { /* keep the last answer */ }
        status.textContent = held && held.topics.includes(topic) === on ? done
            : err && err.code === 'topic_limit' ? err.message : 'Not saved. Try again.';
    }
    drawTopicFollows();
    if (wasAsk) document.querySelector('#topic-ask [data-act="follow"]')?.focus();
}

function offerTopicSignIn(topic) {
    const sec = document.getElementById('sec-anon');
    if (!sec || sec.querySelector('.topic-signin')) return;
    const card = topicEl('div', 'card topic-signin');
    const go = topicEl('a', 'btn btn-primary topic-signin-go', 'Sign in');
    go.href = '/login?return=' + encodeURIComponent(`${window.location.pathname}${window.location.search}#notifications`);
    card.append(topicEl('h3', '', `Follow ${topic}`),
        topicEl('p', '', `Sign in to follow ${topic}. You get a notice when something new is published on it.`), go);
    sec.prepend(card);
    showSection('anon');
}
