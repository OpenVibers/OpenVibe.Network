'use strict';

// The no-URL/no-code rule every layout string follows: the SDK's URL, scheme and code checks (openvibe-sdk/ui-layout)
// in one expression. A layout's name, and a retained part name shown under openvibe.network, must pass it.
const BAD_TEXT = /(?:https?:\/\/|www\.|(?:^|[\s"'(])(?:javascript|data|vbscript|file):|<\s*\/?\s*(?:script|iframe|img|svg|style|a|object|embed)\b|\bon[a-z]{3,}\s*=|=>|\bfunction\s*\(|\beval\s*\(|\brequire\s*\(|\bimport\s*\()/i;

// A product's ui.surface@1 catalog supplies names (up to 80 characters).
// Keep only names of parts actually present in this layout, and drop any that carry a URL or code: this runs
// both when names are stored and when they are read, so an older stored row is filtered too. Never change the
// layout document, and never manufacture a label for old rows lacking names.
function previewPartNames(names, layout) {
    if (typeof names === 'string') {
        try { names = JSON.parse(names); } catch { return {}; }
    }
    if (!names || typeof names !== 'object' || Array.isArray(names)) return {};
    const parts = Array.isArray(layout?.parts) ? layout.parts : [];
    return Object.fromEntries(parts.filter(p => p && typeof p.id === 'string' &&
        Object.hasOwn(names, p.id) && typeof names[p.id] === 'string' &&
        names[p.id].trim() && Array.from(names[p.id]).length <= 80 && !BAD_TEXT.test(names[p.id]))
        .map(p => [p.id, names[p.id]]));
}

function catalogPartNames(catalog, layout) {
    const parts = Array.isArray(catalog?.parts) ? catalog.parts : [];
    return previewPartNames(Object.fromEntries(parts.filter(p => p && typeof p.id === 'string')
        .map(p => [p.id, p.name])), layout);
}

const partName = (part, names) => Object.hasOwn(names, part.id) ? names[part.id] : String(part.id || '');

module.exports = { BAD_TEXT, catalogPartNames, previewPartNames, partName };
