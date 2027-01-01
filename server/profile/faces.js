'use strict';
// ═══════════════════════════════════════════════════════════════
// The avatar address draws a name's own picture (item 124, 12-31).
//
// The site setting `faces` (admin settings, migration 0198): 'letters' (the default, today's letter) or 'names'. With
// 'names', /avatar/<name> and /avatar/u/<subject> answer somebody without a picture with the drawing their name makes:
// openvibe-shared/faces decides whose name draws (nameOf: never an anon, a bot, an agent or a service), and
// openvibe-shared/name-art draws it, still (an <img> on a page is drawn still too) and with fixed ids, so the same name
// is always the same bytes and the same ETag. Until the installed Shared has faces.js the switch reads as letters.
//
// PNG (mail programs, link previews): the drawing is rasterised by what the host has (rsvg-convert, else resvg), at
// most two at once, and kept in the avatar cache (<avatars path>/../avatar-faces, a file per drawing and size, named
// by a hash of the drawing; the folder is not served, so a file there never tells that a name was once drawn). No
// rasteriser, or too many waiting: the drawing is answered as SVG.
// ═══════════════════════════════════════════════════════════════
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MODES = new Set(['letters', 'names']);
const LADDER = [32, 48, 64, 96, 128, 192, 256, 512];   // PNG sizes: any ?s snaps up to one, so the cache stays small
const AT_ONCE = 2, WAITING = 16;

let installed;
/** openvibe-shared's faces + name-art, or null while the installed Shared has none (then the switch reads letters). */
function library() {
    if (installed === undefined) {
        try {
            const faces = require('openvibe-shared/faces'), art = require('openvibe-shared/name-art');
            installed = typeof faces.nameOf === 'function' && typeof art.art === 'function' ? { faces, art } : null;
        } catch { installed = null; }
    }
    return installed;
}

/** 'letters' | 'names': the switch, read now; letters without the library. */
async function mode(db, lib = library()) {
    if (!lib) return 'letters';
    const value = String((await db.getSetting('faces')) ?? 'letters').trim().toLowerCase();
    return MODES.has(value) ? value : 'letters';
}

/** The first rasteriser the host has: (svg, px) → PNG bytes, or null. Looked for once: every caller, also one that
 *  comes while the first is still asking the tools, awaits the same look (never reads "none" before it has ended). */
function hostRasteriser({ tools = [
    ['rsvg-convert', (px) => ['-w', px, '-h', px, '-f', 'png']],
    ['resvg', (px) => ['-w', px, '-h', px, '-', '-c']],
], timeout = 5000 } = {}) {
    let looking;   // the promise of the first tool the host has, or of null
    const has = (bin) => new Promise((ok) => execFile(bin, ['--version'], { timeout: 2000 }, (err) => ok(!err)));
    const look = async () => { for (const t of tools) if (await has(t[0])) return t; return null; };
    return async function rasterise(svg, px) {
        if (!looking) looking = look();
        const found = await looking;
        if (!found) return null;
        return new Promise((ok) => {
            const child = execFile(found[0], found[1](String(px)), { encoding: 'buffer', timeout, maxBuffer: 8 << 20 },
                (err, out) => ok(!err && out && out.length > 8 && out.readUInt32BE(0) === 0x89504e47 ? out : null));
            child.stdin.on('error', () => {});
            child.stdin.end(svg);
        });
    };
}

function createFaces({ lib = library(), cacheDir, rasterise = hostRasteriser(), log = console } = {}) {
    const sizeOf = (s) => Math.max(16, Math.min(512, parseInt(s, 10) || 96));
    /** The drawing for this person at this size, or '' (no library, or a name that does not draw). */
    function svg(person, s) {
        const name = lib && lib.faces.nameOf(person);
        return name ? lib.art.art(name, { size: sizeOf(s), still: true, id: 'ova' }) : '';
    }
    const inFlight = new Map();
    let running = 0;
    const queue = [];
    const slot = () => running < AT_ONCE ? (running++, Promise.resolve()) : new Promise((ok) => queue.push(ok));
    const done = () => { const next = queue.shift(); if (next) next(); else running--; };

    /** The PNG of this person's drawing (from the avatar cache, else rasterised once and kept), or null. */
    async function png(person, s) {
        const size = LADDER.find((n) => n >= sizeOf(s)) || 512;
        const drawn = svg(person, size);
        if (!drawn || !cacheDir) return null;
        const px = Math.min(1024, size * 2);                  // sharp on a 2x screen, as the media sizes are
        const key = crypto.createHash('sha256').update(`${px}\n${drawn}`).digest('hex').slice(0, 40);
        const file = path.join(cacheDir, key + '.png');
        try { return await fs.promises.readFile(file); } catch { /* not kept yet */ }
        if (inFlight.has(key)) return inFlight.get(key);
        if (queue.length >= WAITING) return null;
        const job = (async () => {
            await slot();
            try {
                const out = await rasterise(drawn, px);
                if (out) {
                    await fs.promises.mkdir(cacheDir, { recursive: true });
                    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
                    await fs.promises.writeFile(tmp, out);
                    await fs.promises.rename(tmp, file);
                }
                return out || null;
            } catch (err) {
                if (log && log.warn) log.warn('[avatar] drawing not rasterised:', err.message);
                return null;
            } finally { done(); inFlight.delete(key); }
        })();
        inFlight.set(key, job);
        return job;
    }
    return { mode: (db) => mode(db, lib), svg, png };
}

module.exports = { createFaces, library, mode, hostRasteriser, LADDER };
