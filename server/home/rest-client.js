'use strict';
// The home rests when nobody is there (the owner, 12-27: "improve performance … for hero pages"; the rule on
// openvibe.design/rules: a home page at rest does nothing, as openvibe-shared 4.559.0 made its heroes). Someone is there
// for a few seconds after opening, and again after each pointer move, press, touch, wheel, key or page scroll. When that
// time runs out, <body> gets "is-resting": the page's CSS holds the background lights where they are and lets the
// showcase's loops settle on their finished frame; the showcase stays on the app it shows. The next sign of someone
// wakes it at once. Off screen is Shared's (theme-loader pauses endless loops out of view); Off and Calm are as before.
(function () {
    if (window.OVHomeRest) return;
    const AWAKE_MS = 9000;
    const body = document.body;
    let until = 0, awake = true, timer = 0, glides = [];
    // The loops that settle on their finished frame at rest (the CSS drops them under .is-resting). A CSS transition does
    // not start from where an animation was, so each one that was moving glides there itself, once, in 0.4 s: nothing
    // jumps. Read before the class is set, written after it.
    const SETTLE = '.shw, .now-dot';
    const KEYS = ['offset', 'easing', 'composite', 'computedOffset'];
    function settle() {
        const was = [];
        try {
            for (const a of document.getAnimations()) {
                const fx = a.effect, el = fx && fx.target;
                if (!a.animationName || a.playState !== 'running' || !el || !el.closest || !el.closest(SETTLE)) continue;
                const props = [...new Set(fx.getKeyframes().flatMap((k) => Object.keys(k).filter((p) => !KEYS.includes(p))))];
                const cs = getComputedStyle(el, fx.pseudoElement);
                was.push({ el, pe: fx.pseudoElement, props, from: Object.fromEntries(props.map((p) => [p, cs[p]])) });
            }
        } catch { /* no Web Animations here: the loops simply stop */ }
        return () => {
            for (const w of was) {
                const cs = getComputedStyle(w.el, w.pe), to = Object.fromEntries(w.props.map((p) => [p, cs[p]]));
                if (w.props.some((p) => to[p] !== w.from[p])) try { glides.push(w.el.animate([w.from, to], { duration: 400, easing: 'ease-out', pseudoElement: w.pe || undefined })); } catch { /* it stands at its frame */ }
            }
        };
    }
    function set(on) {
        if (on === awake) return;
        awake = on;
        // Woken mid-glide: the loops start again at once, so the glide ends here.
        glides.forEach((g) => g.cancel()); glides = [];
        const glide = on ? null : settle();
        body.classList.toggle('is-resting', !on);
        if (glide) glide();
        document.dispatchEvent(new CustomEvent('ov:home-rest', { detail: { awake: on } }));
    }
    // A one-second look while awake, none at rest: a move only writes a time, and nothing runs once the page rests.
    function look() {
        timer = 0;
        if (Date.now() < until && !document.hidden) timer = setTimeout(look, 1000);
        else set(false);
    }
    function wake() {
        until = Date.now() + AWAKE_MS;
        set(true);
        if (!timer) timer = setTimeout(look, 1000);
    }
    for (const ev of ['pointermove', 'pointerdown', 'touchstart', 'wheel', 'keydown']) addEventListener(ev, wake, { passive: true, capture: true });
    // The page's own scroll only: a strip that scrolls itself (a peek) is not somebody.
    addEventListener('scroll', wake, { passive: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
    // The first seconds after opening count from when the page has opened, not from its first line.
    addEventListener('load', wake, { once: true });
    window.OVHomeRest = { awake: () => awake };
    wake();
})();
