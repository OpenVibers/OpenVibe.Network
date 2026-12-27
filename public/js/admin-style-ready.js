'use strict';
// The head already requested every sheet; the tiny critical skeleton can paint
// while non-blocking media=print links load. A failed or stuck sheet gets one
// fresh attempt; after a second failure, the basic controls remain accessible.
(function () {
    const doc = document, html = doc.documentElement;
    html.dataset.adminStyles = 'loading';
    html.dataset.adminBoot = 'loading';
    const load = original => new Promise(resolve => {
        const href = original.getAttribute('href');
        function request(link, attempt) {
            let ended = false;
            const usable = () => {
                if (!link.sheet) return false;
                if (original.id !== 'admin-first-css') return true;
                // Chromium may leave an empty CSSOM sheet for a refused
                // blocking request. Only the actual shell counts as ready.
                try { return [...link.sheet.cssRules].some(rule => rule.selectorText === '#admin-style-skeleton'); }
                catch { return false; }
            };
            const finish = ok => {
                if (ended) return;
                ended = true;
                clearTimeout(timeout);
                if (ok) { link.media = 'all'; resolve(true); }
                else if (!attempt) {
                    const retry = link.cloneNode(false);
                    retry.href = href + (href.includes('?') ? '&' : '?') + 'admin-style-retry=1';
                    request(retry, 1);
                    link.replaceWith(retry);
                } else { link.media = 'not all'; resolve(false); }
            };
            const timeout = setTimeout(() => finish(false), 5000);
            link.addEventListener('load', () => finish(usable()), { once: true });
            link.addEventListener('error', () => finish(false), { once: true });
            // Cached links can have finished before this script ran.
            if (usable()) finish(true);
            // The first sheet precedes this parser-blocking script, so a missing
            // sheet here already failed; retry now instead of waiting again.
            else if (!attempt && original.id === 'admin-first-css') finish(false);
        }
        request(original, 0);
    });
    const sheets = [...doc.querySelectorAll('link[data-admin-style]')];
    window.OpenVibeAdminStyleReady = Promise.all(sheets.map(load)).then(results => {
        if (results[sheets.findIndex(link => link.id === 'openvibe-navbar-styles')] === false) html.dataset.adminNavbarMissing = 'true';
        html.dataset.adminStyles = results.every(Boolean) ? 'ready' : 'degraded';
        return html.dataset.adminStyles;
    });
})();
