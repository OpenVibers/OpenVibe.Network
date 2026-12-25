'use strict';
// ═══════════════════════════════════════════════════════════════
// Brand profiles, the stored picture against the approved mark (plan new 373). The admin readback
// (server/profile/brand-check.js) asks openvibe.media for the first bytes of each brand account's stored picture, reads
// its real width and height from the file header, and compares them with Network's approved mark: the app icons
// openvibe-shared ships for the network (icons/network-512.png, -192.png), measured from the files themselves.
//
//   approved()                 [{ name, width, height }], largest first
//   sizeOf(buffer)             { type, width, height } from a PNG, GIF, WebP, JPEG or AVIF header, or null
//   measure(url, fetchImpl)    GET with Range (64 KB at most, 6 s): { type, width, height } or { error }
//   judge(stored, need)        { state: 'ok' | 'partial', say }: another shape than the mark is stretched or cut, a
//                              picture smaller than `need` px is enlarged; a size that could not be read is not done
//
// Read only: one GET of a picture already public on openvibe.media, nothing stored, no account changed.
// ═══════════════════════════════════════════════════════════════
const fs = require('fs');
const appIcons = require('openvibe-shared/app-icons');

const SITE = 'network';
const HEAD_BYTES = 64 * 1024;
const TIMEOUT_MS = 6000;
const SHAPE_SLACK = 0.01;   // 1 %: a rounding pixel is not a stretch

/** Width and height from an image file's first bytes; null for anything this cannot read. */
function sizeOf(b) {
    if (!Buffer.isBuffer(b) || b.length < 12) return null;
    const ok = (type, width, height) => (width > 0 && height > 0 ? { type, width, height } : null);
    if (b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR' && b.length >= 24) return ok('png', b.readUInt32BE(16), b.readUInt32BE(20));
    if (b.toString('latin1', 0, 4) === 'GIF8') return ok('gif', b.readUInt16LE(6), b.readUInt16LE(8));
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' && b.length >= 16) {
        const kind = b.toString('latin1', 12, 16);
        if (kind === 'VP8 ' && b.length >= 30) return ok('webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
        if (kind === 'VP8L' && b.length >= 25) return ok('webp', 1 + (((b[22] & 0x3f) << 8) | b[21]), 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)));
        if (kind === 'VP8X' && b.length >= 30) return ok('webp', 1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
        return null;
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
        let i = 2;
        while (i + 9 < b.length) {
            if (b[i] !== 0xff) return null;
            const m = b[i + 1];
            if (m === 0xff) { i++; continue; }
            if ((m >= 0xd0 && m <= 0xd9) || m === 0x01) { i += 2; continue; }
            if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok('jpeg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
            i += 2 + b.readUInt16BE(i + 2);
        }
        return null;
    }
    if (b.toString('latin1', 4, 8) === 'ftyp' && /^avi[fs]$/.test(b.toString('latin1', 8, 12))) {
        const at = b.indexOf('ispe', 0, 'latin1');
        if (at > 0 && at + 16 <= b.length) return ok('avif', b.readUInt32BE(at + 8), b.readUInt32BE(at + 12));
    }
    return null;
}

let _approved = null;
/** Network's approved mark at every size openvibe-shared ships it, measured from the files: largest first. */
function approved() {
    if (_approved) return _approved;
    const site = appIcons.site(SITE);
    const out = [];
    for (const px of [512, 192]) {
        const name = `icons/${site.icon}-${px}.png`;
        const size = sizeOf(fs.readFileSync(appIcons.path(name)));
        if (size) out.push({ name: name.slice(6), width: size.width, height: size.height });
    }
    if (!out.length) throw new Error('openvibe-shared ships no approved network mark');
    _approved = out.sort((a, b) => b.width * b.height - a.width * a.height);
    return _approved;
}

async function firstBytes(res) {
    if (!res.body || typeof res.body.getReader !== 'function') return Buffer.from(await res.arrayBuffer()).subarray(0, HEAD_BYTES);
    const reader = res.body.getReader();
    const parts = [];
    let n = 0;
    try {
        while (n < HEAD_BYTES) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(Buffer.from(value));
            n += value.length;
        }
    } finally { try { await reader.cancel(); } catch { /* already closed */ } }
    return Buffer.concat(parts).subarray(0, HEAD_BYTES);
}

/** The stored picture's real size: its first bytes from openvibe.media (the original, never a resized copy). */
async function measure(url, fetchImpl = globalThis.fetch) {
    try {
        const res = await fetchImpl(url, { method: 'GET', redirect: 'follow', headers: { Range: `bytes=0-${HEAD_BYTES - 1}`, Accept: 'image/*' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!(res.ok || res.status === 206)) {
            try { if (res.body && res.body.cancel) await res.body.cancel(); } catch { /* */ }
            return { error: `openvibe.media answered ${res.status}` };
        }
        return sizeOf(await firstBytes(res)) || { error: 'not a picture this check can read' };
    } catch { return { error: 'openvibe.media did not answer in time' }; }
}

/** The stored size against the approved mark: its shape, and at least `need` px so no place enlarges it. */
function judge(stored, need) {
    const mark = approved()[0];
    const markSize = `${mark.width} × ${mark.height} px`;
    if (!stored || stored.error || !stored.width) {
        return { state: 'partial', say: `Could not read the stored picture's size (${(stored && stored.error) || 'not checked'}), so it is not marked complete.` };
    }
    const size = `${stored.width} × ${stored.height} px`;
    const shape = (stored.width / stored.height) / (mark.width / mark.height);
    if (Math.abs(shape - 1) > SHAPE_SLACK) {
        return { state: 'partial', say: `Stored at ${size}, not the shape of the approved mark (${markSize}): the round frame stretches or cuts it. Set the approved mark again.` };
    }
    if (Math.min(stored.width, stored.height) < need) {
        return { state: 'partial', say: `Stored at ${size}, smaller than the ${need} px the profile page asks for on sharp screens, so it is enlarged and blurs. Set the approved ${markSize} mark.` };
    }
    return { state: 'ok', say: `Stored at ${size}: the approved mark's shape, and large enough for every place it is drawn.` };
}

module.exports = { sizeOf, approved, measure, judge, HEAD_BYTES };
