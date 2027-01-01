'use strict';
// A reading in Latin letters for a name written in another script, so a first username can come from the person's
// own name. Only a suggestion: it never decides a login, a lookup or a claim, and whatever has no reading here (Han,
// emoji, scripts not listed) is dropped. Cyrillic, Greek, Latin letters NFKD cannot split, Japanese kana, Hangul,
// Arabic, Hebrew, Thai and Devanagari, as far as a table without a dictionary goes.
const pairs = (text) => new Map(text.trim().split(/\s+/).map((p) => { const at = p.indexOf(':'); return [p.slice(0, at), p.slice(at + 1)]; }));
const TABLE = pairs(`
    а:a б:b в:v г:g д:d е:e ё:yo ж:zh з:z и:i й:y к:k л:l м:m н:n о:o п:p р:r с:s т:t у:u ф:f х:kh ц:ts ч:ch ш:sh
    щ:shch ъ: ы:y ь: э:e ю:yu я:ya є:ye і:i ї:yi ґ:g ў:u ђ:dj ј:j љ:lj њ:nj ћ:c џ:dz ѓ:gj ќ:kj ѕ:dz қ:q ғ:gh ү:u
    ұ:u ң:ng һ:h ә:a ө:o
    α:a β:v γ:g δ:d ε:e ζ:z η:i θ:th ι:i κ:k λ:l μ:m ν:n ξ:x ο:o π:p ρ:r σ:s ς:s τ:t υ:y φ:f χ:ch ψ:ps ω:o
    ß:ss æ:ae œ:oe ø:o đ:d ł:l þ:th ð:d ı:i ħ:h ー:
    ا:a أ:a إ:i آ:a ب:b ت:t ث:th ج:j ح:h خ:kh د:d ذ:dh ر:r ز:z س:s ش:sh ص:s ض:d ط:t ظ:z ع: غ:gh ف:f ق:q ك:k ل:l
    م:m ن:n ه:h و:w ي:y ى:a ة:a ء: ؤ: ئ: پ:p چ:ch ژ:zh گ:g ک:k ی:y \u064e:a \u064f:u \u0650:i
    א: ב:b ג:g ד:d ה:h ו:v ז:z ח:ch ט:t י:y כ:k ך:k ל:l מ:m ם:m נ:n ן:n ס:s ע: פ:p ף:f צ:ts ץ:ts ק:k ר:r ש:sh ת:t
    ก:k ข:kh ฃ:kh ค:kh ฅ:kh ฆ:kh ง:ng จ:ch ฉ:ch ช:ch ซ:s ฌ:ch ญ:y ฎ:d ฏ:t ฐ:th ฑ:th ฒ:th ณ:n ด:d ต:t ถ:th ท:th
    ธ:th น:n บ:b ป:p ผ:ph ฝ:f พ:ph ฟ:f ภ:ph ม:m ย:y ร:r ล:l ว:w ศ:s ษ:s ส:s ห:h ฬ:l อ: ฮ:h ะ:a \u0e31:a า:a ำ:am
    \u0e34:i \u0e35:i \u0e36:ue \u0e37:ue \u0e38:u \u0e39:u
`);
// Thai vowels written before their consonant but read after it.
const THAI_LEAD = new Map([['เ', 'e'], ['แ', 'ae'], ['โ', 'o'], ['ใ', 'ai'], ['ไ', 'ai']]);
const KANA = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんがぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽぁぃぅぇぉゔ';
const ROMAJI = ('a i u e o ka ki ku ke ko sa shi su se so ta chi tsu te to na ni nu ne no ha hi fu he ho ma mi mu me mo ' +
    'ya yu yo ra ri ru re ro wa wo n ga gi gu ge go za ji zu ze zo da ji zu de do ba bi bu be bo pa pi pu pe po a i u e o vu').split(' ');
const SMALL_Y = new Map([['ゃ', 'a'], ['ゅ', 'u'], ['ょ', 'o']]);
const HANGUL_L = 'g kk n d tt r m b pp s ss _ j jj ch k t p h'.split(' ');
const HANGUL_V = 'a ae ya yae eo e yeo ye o wa wae oe yo u wo we wi yu eu ui i'.split(' ');
const HANGUL_T = '_ k k k n n n t l k m l l l p l m p p t t ng t t k t p t'.split(' ');
const DEVA_C = pairs(`क:k ख:kh ग:g घ:gh ङ:n च:ch छ:chh ज:j झ:jh ञ:n ट:t ठ:th ड:d ढ:dh ण:n त:t थ:th द:d ध:dh न:n प:p फ:ph ब:b
    भ:bh म:m य:y र:r ल:l व:v श:sh ष:sh स:s ह:h`);
const DEVA_V = pairs('अ:a आ:aa इ:i ई:ee उ:u ऊ:oo ऋ:ri ए:e ऐ:ai ओ:o औ:au');
const DEVA_NASAL = pairs('ं:n ँ:n ः:h'); // after a consonant its "a" is said: संजय, sanjay
const DEVA_SIGN = pairs('ा:a ि:i ी:i ु:u ू:u ृ:ri े:e ै:ai ो:o ौ:au');
const VIRAMA = '\u094d';

const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** The name with every letter that has a reading written in Latin letters; what has none becomes a space. */
function transliterate(input) {
    const chars = [...String(input || '').normalize('NFC')];
    let out = '';
    let inherent = false; // the Devanagari consonant just written still carries its "a"
    let lead = '';        // a Thai vowel waiting for its consonant
    const endWord = () => { if (inherent) out = out.slice(0, -1); inherent = false; };
    for (let i = 0; i < chars.length; i++) {
        const c = chars[i];
        const code = c.codePointAt(0);
        if (DEVA_SIGN.has(c) || c === VIRAMA) {
            if (inherent) out = out.slice(0, -1);
            out += DEVA_SIGN.get(c) || '';
            inherent = false;
            continue;
        }
        if (c === '\u093c') continue; // nukta
        if (DEVA_NASAL.has(c)) { out += DEVA_NASAL.get(c); inherent = false; continue; }
        // Inside a word every consonant keeps its "a"; only the last one's is dropped (राम, ram; संजय, sanjay).
        if (DEVA_C.has(c)) { out += DEVA_C.get(c) + 'a'; inherent = true; continue; }
        if (DEVA_V.has(c)) { out += DEVA_V.get(c); inherent = false; continue; }
        endWord();
        if (code >= 0xac00 && code <= 0xd7a3) {
            const s = code - 0xac00;
            out += [HANGUL_L[Math.floor(s / 588)], HANGUL_V[Math.floor((s % 588) / 28)], HANGUL_T[s % 28]].join('').replace(/_/g, '');
            continue;
        }
        const kana = code >= 0x30a1 && code <= 0x30f6 ? String.fromCodePoint(code - 0x60) : c; // katakana as hiragana
        if (kana === 'っ') { const next = ROMAJI[KANA.indexOf(chars[i + 1] && toHira(chars[i + 1]))]; out += next ? next[0] : ''; continue; }
        if (SMALL_Y.has(kana)) { out = /(sh|ch|j)i$/.test(out) ? out.slice(0, -1) + SMALL_Y.get(kana) : /i$/.test(out) ? out.slice(0, -1) + 'y' + SMALL_Y.get(kana) : out; continue; }
        if (KANA.includes(kana)) { out += ROMAJI[KANA.indexOf(kana)]; continue; }
        if (THAI_LEAD.has(c)) { lead += THAI_LEAD.get(c); continue; }
        const lower = c.toLowerCase();
        const read = TABLE.get(lower) ?? TABLE.get(lower.normalize('NFD')[0]);
        if (read !== undefined) {
            out += lower !== c ? upper(read) : read;
            if (lead && /^[\u0e01-\u0e2e]$/.test(c)) { out += lead; lead = ''; }
            continue;
        }
        out += /[\p{L}\p{N}]/u.test(c) && /^[\x00-\x7f]$/.test(c.normalize('NFKD').replace(/\p{M}/gu, '')) ? c : /\p{M}/u.test(c) ? '' : ' ';
    }
    endWord();
    return (out + lead).replace(/\s+/g, ' ');
}
function toHira(c) {
    const code = c.codePointAt(0);
    return code >= 0x30a1 && code <= 0x30f6 ? String.fromCodePoint(code - 0x60) : c;
}

module.exports = { transliterate };
