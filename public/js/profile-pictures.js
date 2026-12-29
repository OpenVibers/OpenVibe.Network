'use strict';
// Lately: do not leave a broken-picture rectangle. The mark is already rendered, and
// the next known public candidate is only requested after the previous one has failed.
(function () {
    for (const slot of document.querySelectorAll('[data-pf-pictures]')) {
        const img = slot.querySelector('img');
        if (!img) continue;
        let candidates;
        try { candidates = JSON.parse(slot.dataset.pfPictures); } catch { continue; }
        if (!Array.isArray(candidates) || !candidates.length) continue;
        let index = 0;
        const ready = () => {
            if (index >= candidates.length || !img.naturalWidth) return;
            slot.classList.toggle('is-avatar', candidates[index].kind === 'avatar');
            slot.classList.add('is-ready');
        };
        const next = () => {
            if (index >= candidates.length || !img.complete || img.naturalWidth) return;
            slot.classList.remove('is-ready', 'is-avatar');
            index++;
            if (index >= candidates.length) { img.remove(); return; }
            img.src = candidates[index].url;
        };
        img.addEventListener('load', ready);
        img.addEventListener('error', next);
        // Lazy or cached images may have settled before this deferred script starts.
        if (img.complete) {
            if (img.naturalWidth) ready();
            else next();
        }
    }
})();
