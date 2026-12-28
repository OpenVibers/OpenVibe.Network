'use strict';
// The home showcase (server/home/showcase.js): one site on stage at a time, its tile centred and zoomed in the row
// above, its headline word lit. Advances on its own while someone is there (rest-client.js); a hover, a focus, a touch
// or the pause button stops it, and it rests while off screen, in a hidden tab, or once nobody has been there for a few
// seconds: then it stays on the app it shows. html[data-ov-motion]: calm = slower, off = never on its own.
(function () {
    const root = document.querySelector('.shw');
    if (!root || root.dataset.ready) return;
    root.dataset.ready = '1';
    const row = root.querySelector('.shw-row');
    const track = root.querySelector('.shw-track');
    const tiles = [...root.querySelectorAll('.shw-tile')];
    const slides = [...root.querySelectorAll('.shw-slide')];
    const dots = [...root.querySelectorAll('.shw-dot')];
    const ctl = root.querySelector('.shw-ctl');
    const pause = root.querySelector('.shw-pause');
    if (!row || !track || slides.length < 2 || tiles.length !== slides.length) return;
    const words = new Map([...document.querySelectorAll('.hero-words .hw')].map((a) => [a.textContent.replace(/\.$/, '').trim(), a]));
    const motion = () => {
        const value = document.documentElement.dataset.ovMotion;
        if (value === 'off' || value === 'full') return value;
        // Shared's appearance control calls this preference Calm, but emits "reduced" on <html>.
        return value === 'reduced' || value === 'calm' || (!value && matchMedia('(prefers-reduced-motion: reduce)').matches) ? 'calm' : 'full';
    };
    const STEP = () => (motion() === 'calm' ? 8000 : 5200);
    let at = 0, timer = 0, held = false, userPaused = false, visible = true, hover = false, resumeAt = 0;
    let awake = !window.OVHomeRest || window.OVHomeRest.awake();

    root.classList.add('is-js');
    ctl.hidden = false;

    function centre() {
        const t = tiles[at];
        const off = track.clientWidth / 2 - (t.offsetLeft + t.offsetWidth / 2);
        row.style.transform = `translateX(${Math.round(off)}px)`;
    }
    function show(i, { user = false } = {}) {
        const previous = at;
        at = (i + slides.length) % slides.length;
        const moveFocus = previous !== at && slides[previous].contains(document.activeElement);
        slides.forEach((s, k) => {
            const on = k === at;
            s.classList.toggle('is-on', on);
            s.inert = !on;
            s.setAttribute('aria-hidden', on ? 'false' : 'true');
        });
        tiles.forEach((t, k) => {
            const d = Math.min(Math.abs(k - at), slides.length - Math.abs(k - at));
            t.classList.toggle('is-on', k === at);
            t.dataset.d = String(Math.min(d, 3));
            if (k === at) t.setAttribute('aria-current', 'true'); else t.removeAttribute('aria-current');
        });
        dots.forEach((d, k) => d.classList.toggle('is-on', k === at));
        const word = slides[at].dataset.word;
        words.forEach((a, w) => a.classList.toggle('is-lit', w === word));
        centre();
        // An arrow key on the old slide's link should not drop focus to the document as it becomes inert.
        if (moveFocus) slides[at].querySelector('.shw-go').focus({ preventScroll: true });
        if (user) { resumeAt = Date.now() + 12000; }
        schedule();
    }
    function running() { return awake && !userPaused && !held && !hover && visible && !document.hidden && motion() !== 'off' && Date.now() >= resumeAt; }
    function schedule() {
        clearTimeout(timer);
        root.style.setProperty('--shw-step', `${STEP()}ms`);
        root.classList.toggle('is-running', running());
        dots.forEach((d) => { d.style.animation = 'none'; void d.offsetWidth; d.style.animation = ''; });
        if (running()) timer = setTimeout(() => show(at + 1), STEP());
        else if (!userPaused && Date.now() < resumeAt) timer = setTimeout(schedule, resumeAt - Date.now() + 50);
    }

    tiles.forEach((t, i) => t.addEventListener('click', (e) => { e.preventDefault(); show(i, { user: true }); }));
    root.querySelector('.shw-prev').addEventListener('click', () => show(at - 1, { user: true }));
    root.querySelector('.shw-next').addEventListener('click', () => show(at + 1, { user: true }));
    pause.addEventListener('click', () => {
        userPaused = !userPaused;
        root.classList.toggle('is-paused', userPaused);
        pause.setAttribute('aria-pressed', String(userPaused));
        pause.setAttribute('aria-label', userPaused ? 'Play the showcase' : 'Pause the showcase');
        resumeAt = 0;
        // An explicit Play beats the focus left on this button and the mouse over the card; the next hover or focus holds.
        if (!userPaused) { held = false; hover = false; }
        schedule();
    });
    root.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { hover = true; schedule(); } });
    root.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { hover = false; schedule(); } });
    // After Play the pointer is still inside, so no pointerenter comes: moving onto the stage or the tiles holds again.
    root.addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse' && !hover && !ctl.contains(e.target)) { hover = true; schedule(); } });
    root.addEventListener('focusin', () => { held = true; schedule(); });
    root.addEventListener('focusout', () => { if (!root.contains(document.activeElement)) { held = false; schedule(); } });
    root.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') { e.preventDefault(); show(at + 1, { user: true }); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); show(at - 1, { user: true }); }
    });
    // Swipe the stage or the row: a short horizontal flick moves one site.
    let x0 = null, y0 = 0;
    root.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse') { x0 = e.clientX; y0 = e.clientY; } });
    root.addEventListener('pointerup', (e) => {
        if (x0 == null) return;
        const dx = e.clientX - x0, dy = e.clientY - y0;
        x0 = null;
        if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) show(at + (dx < 0 ? 1 : -1), { user: true });
    });
    root.addEventListener('pointercancel', () => { x0 = null; });
    document.addEventListener('visibilitychange', schedule);
    // At rest the stage keeps its app (the timer stops, its loops settle in CSS); the first sign of someone goes on.
    document.addEventListener('ov:home-rest', (e) => { awake = !!(e.detail && e.detail.awake); schedule(); });
    if ('IntersectionObserver' in window) {
        new IntersectionObserver((es) => { visible = es.some((x) => x.isIntersecting); schedule(); }, { threshold: 0.25 }).observe(root);
    }
    new MutationObserver(schedule).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ov-motion'] });
    addEventListener('resize', centre, { passive: true });
    show(0);
})();
