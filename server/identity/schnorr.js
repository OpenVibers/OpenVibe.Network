'use strict';
/**
 * BIP-340 Schnorr signature verification on secp256k1, the signature of every Nostr event (NIP-01: "Signatures,
 * public key, and encodings are done according to the Schnorr signatures standard for the curve secp256k1").
 * Node's crypto has secp256k1 ECDSA but not BIP-340, and the repository has no curve library, so this is the
 * algorithm as https://github.com/bitcoin/bips/blob/master/bip-0340.mediawiki#verification (read 2027-01-01)
 * writes it, checked against its test vectors (test/code-links-more.test.js). Verification only: nothing here
 * holds a secret, so it need not run in constant time.
 */
const crypto = require('crypto');

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];

const mod = (a, m = P) => ((a % m) + m) % m;
function inv(a) {
    let [x, y, u, v] = [mod(a), P, 1n, 0n];
    while (x !== 0n) { const q = y / x; [x, y, u, v] = [y - q * x, x, v - q * u, u]; }
    return mod(v);
}
function pow(b, e) {
    let r = 1n;
    for (b = mod(b); e > 0n; e >>= 1n, b = mod(b * b)) if (e & 1n) r = mod(r * b);
    return r;
}
/** Jacobian points [X, Y, Z] (x = X/Z², y = Y/Z³), so no inverse per step; null is the point at infinity. */
function dbl(a) {
    if (!a || a[1] === 0n) return null;
    const [x, y, z] = a, yy = mod(y * y), s = mod(4n * x * yy), m = mod(3n * x * x);
    const x3 = mod(m * m - 2n * s);
    return [x3, mod(m * (s - x3) - 8n * yy * yy), mod(2n * y * z)];
}
function add(a, b) {
    if (!a) return b;
    if (!b) return a;
    const z1z1 = mod(a[2] * a[2]), z2z2 = mod(b[2] * b[2]);
    const u1 = mod(a[0] * z2z2), u2 = mod(b[0] * z1z1), s1 = mod(a[1] * b[2] * z2z2), s2 = mod(b[1] * a[2] * z1z1);
    if (u1 === u2) return s1 === s2 ? dbl(a) : null;
    const h = mod(u2 - u1), r = mod(s2 - s1), hh = mod(h * h), hhh = mod(h * hh), v = mod(u1 * hh);
    const x3 = mod(r * r - hhh - 2n * v);
    return [x3, mod(r * (v - x3) - s1 * hhh), mod(h * a[2] * b[2])];
}
function mul(pt, k) {
    let r = null;
    for (let q = [pt[0], pt[1], 1n]; k > 0n; k >>= 1n, q = dbl(q)) if (k & 1n) r = add(r, q);
    return r;
}
/** Back to affine [x, y], or null. */
function affine(a) {
    if (!a) return null;
    const zi = inv(a[2]), zi2 = mod(zi * zi);
    return [mod(a[0] * zi2), mod(a[1] * zi2 * zi)];
}
function liftX(x) {
    if (x >= P) return null;
    const c = mod(x * x * x + 7n), y = pow(c, (P + 1n) / 4n);
    if (mod(y * y) !== c) return null;
    return [x, y & 1n ? P - y : y];
}
const big = (buf) => BigInt(`0x${buf.toString('hex') || '0'}`);
const bytes32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
function taggedHash(tag, ...parts) {
    const t = crypto.createHash('sha256').update(tag).digest();
    return crypto.createHash('sha256').update(t).update(t).update(Buffer.concat(parts)).digest();
}

/** Verify(pk, m, sig): pk 32 bytes, msg any bytes, sig 64 bytes, each a Buffer or hex. → boolean, never throws. */
function verify(pk, msg, sig) {
    try {
        [pk, msg, sig] = [pk, msg, sig].map((v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'hex')));
        if (pk.length !== 32 || sig.length !== 64) return false;
        const pt = liftX(big(pk));
        const r = big(sig.subarray(0, 32)), s = big(sig.subarray(32));
        if (!pt || r >= P || s >= N) return false;
        const e = mod(big(taggedHash('BIP0340/challenge', bytes32(r), pk, msg)), N);
        const R = affine(add(mul(G, s), mul([pt[0], P - pt[1]], e)));
        return !!R && (R[1] & 1n) === 0n && R[0] === r;
    } catch { return false; }
}

module.exports = { verify, taggedHash, _curve: { G, N, P, mul: (pt, k) => affine(mul(pt, k)), bytes32, big } };
