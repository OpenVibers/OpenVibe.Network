'use strict';
(function () {
    const belt = document.querySelector('.belt');
    const viewport = belt?.querySelector('.belt-window');
    const toggle = belt?.querySelector('.belt-toggle');
    const rows = [...(belt?.querySelectorAll('.belt-row') || [])];
    if (!viewport || !toggle || rows.length !== 2) return;
    const tracks = rows.map((row) => row.querySelector('.belt-track'));
    if (!tracks.every(Boolean)) return;
    const links = tracks.flatMap((track) => [...track.children]);
    const half = tracks[0].children.length;
    const small = matchMedia('(max-width: 600px)');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    const key = 'ov-home-belt-paused';
    let paused = false, copies = [], keyboard = false;
    // Folded far below the first screen (render.js FOLD_FIRST), the belt is laid out and set moving when it opens: the
    // copies and the motion wait for it, and nothing inside it is written while it is folded.
    const F = window.OVFold, when = (k, fn) => (F ? F.later(belt, k, fn) : fn);
    try { paused = localStorage.getItem(key) === '1'; } catch { /* optional */ }

    const sync = when('sync', () => {
        const off = reduce.matches || document.documentElement.dataset.ovMotion === 'off';
        const animated = !off && !paused && !keyboard;
        toggle.hidden = off;
        toggle.textContent = paused ? 'Resume motion' : 'Pause motion';
        if (animated && !belt.classList.contains('is-animated')) viewport.scrollLeft = 0;
        belt.classList.toggle('is-animated', animated);
    });

    const layout = when('layout', () => {
        const focus = document.activeElement;
        for (const copy of copies) copy.remove();
        links.forEach((link, i) => tracks[small.matches || i < half ? 0 : 1].append(link));
        copies = tracks.map((track, i) => {
            const copy = track.cloneNode(true);
            copy.classList.add('belt-copy');
            copy.setAttribute('aria-hidden', 'true');
            copy.setAttribute('inert', '');
            for (const a of copy.querySelectorAll('a')) {
                a.removeAttribute('href'); a.removeAttribute('title'); a.tabIndex = -1;
            }
            // Both lanes start on their own real links, even though they move in opposite directions.
            rows[i].insertBefore(copy, i === 1 ? track : null);
            return copy;
        });
        if (links.includes(focus)) focus.focus({ preventScroll: true });
        sync();
    });

    toggle.addEventListener('click', () => {
        paused = !paused;
        try { localStorage.setItem(key, paused ? '1' : '0'); } catch { /* still works in this tab */ }
        sync();
    });
    viewport.addEventListener('focusin', (event) => {
        if (!event.target.matches(':focus-visible')) return;
        keyboard = true;
        sync();
        if (event.target !== viewport) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    viewport.addEventListener('focusout', (event) => {
        if (viewport.contains(event.relatedTarget)) return;
        keyboard = false;
        sync();
    });
    for (const [query, handler] of [[small, layout], [reduce, sync]]) {
        if (query.addEventListener) query.addEventListener('change', handler);
        else query.addListener(handler);
    }
    new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ov-motion'] });
    layout();
})();
