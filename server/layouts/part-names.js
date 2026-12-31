'use strict';

// A product's ui.surface@1 catalog supplies names (up to 80 characters).
// Keep only names of parts actually present in this layout. Never change the
// layout document, and never manufacture a label for old rows lacking names.
function previewPartNames(names, layout) {
    if (typeof names === 'string') {
        try { names = JSON.parse(names); } catch { return {}; }
    }
    if (!names || typeof names !== 'object' || Array.isArray(names)) return {};
    const parts = Array.isArray(layout?.parts) ? layout.parts : [];
    return Object.fromEntries(parts.filter(p => p && typeof p.id === 'string' &&
        Object.hasOwn(names, p.id) && typeof names[p.id] === 'string' &&
        names[p.id].trim() && Array.from(names[p.id]).length <= 80)
        .map(p => [p.id, names[p.id]]));
}

function catalogPartNames(catalog, layout) {
    const parts = Array.isArray(catalog?.parts) ? catalog.parts : [];
    return previewPartNames(Object.fromEntries(parts.filter(p => p && typeof p.id === 'string')
        .map(p => [p.id, p.name])), layout);
}

const partName = (part, names) => Object.hasOwn(names, part.id) ? names[part.id] : String(part.id || '');

module.exports = { catalogPartNames, previewPartNames, partName };
