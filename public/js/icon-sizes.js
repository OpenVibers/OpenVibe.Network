'use strict';
// Network's pictures and icon boxes have intrinsic dimensions before any sheet
// arrives. CSS can refine a box; it is not the sole source of its size.
(function (root) {
    const dimension = (value, fallback = 24) => {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(4096, Math.round(n))) : fallback;
    };
    const iconSize = (value, fallback = 24) => Math.min(64, dimension(value, fallback));
    function attrs(width, height = width) {
        return 'width="' + dimension(width) + '" height="' + dimension(height) + '"';
    }
    function svg(markup, width, height = width) {
        return String(markup).replace(/^<svg\b([^>]*)>/, (_, rest) => '<svg' + rest +
            (/(?:^|\s)width\s*=/.test(rest) ? '' : ' width="' + iconSize(width) + '"') +
            (/(?:^|\s)height\s*=/.test(rest) ? '' : ' height="' + iconSize(height) + '"') + '>');
    }
    // Dependency-owned glyphs can arrive after this document's own scripts.
    // Observe their insertion before paint, without touching charts, illustrations
    // or media. Own template pictures use attrs() directly at creation.
    const ICONS = 'svg.ovnav-ic, svg.ovk-i, .ovnav-orb > svg, .ov-icon > svg, .ov-appicon svg, .ovnav-brand svg, i[data-ov-icon] > svg, i[data-ov-brand] > svg, i.ovg > svg, i[class*="fa-"] > svg, .pf-place-i > svg';
    const ADMIN = '.page svg:not(.setup-picture), .page img, #navbar-mount img';
    function setSize(el) {
        const image = el.tagName.toLowerCase() === 'img';
        const parent = el.parentElement;
        let size = image ? 48 : 24;
        if (el.matches('.ovnav-ic, .ovk-i') || parent?.matches('i, .icon')) size = 18;
        const box = el.closest('.ov-icon, .ov-appicon');
        if (box?.style) size = iconSize(parseFloat(box.style.getPropertyValue('--ovi-size') || box.style.getPropertyValue('--ova-size')) || size);
        if (el.matches('.ovnav-orb > svg')) size = 28;
        if (!el.hasAttribute('width')) el.setAttribute('width', String(size));
        if (!el.hasAttribute('height')) el.setAttribute('height', String(size));
    }
    function size(rootNode, admin = false) {
        const selector = admin ? ICONS + ', ' + ADMIN : ICONS;
        if (rootNode.matches?.(selector)) setSize(rootNode);
        rootNode.querySelectorAll?.(selector).forEach(setSize);
    }
    function watch(doc, admin = false) {
        size(doc, admin);
        if (typeof root.MutationObserver !== 'function') return null;
        const observer = new root.MutationObserver(records => {
            for (const record of records) for (const node of record.addedNodes)
                if (node.nodeType === 1) size(node, admin);
        });
        observer.observe(doc.documentElement, { childList: true, subtree: true });
        return observer;
    }
    const api = { attrs, svg, size, watch };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else if (root.document) {
        root.OpenVibeIconSizes = api;
        watch(root.document, root.location.pathname === '/admin' || root.location.pathname.startsWith('/admin/'));
    }
})(typeof window !== 'undefined' ? window : globalThis);
