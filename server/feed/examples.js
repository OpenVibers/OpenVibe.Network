'use strict';

/**
 * GET /api/v1/feed/examples: the words every site's empty search field walks through ("Search …") and the Feed's
 * example buttons (openvibe-shared ov-home.js). On 2026-12-28 one of them was an advert somebody pasted ("공장 사장님 소개
 * 1억 원 드립니다 — RE100에너지", "give my factory's introduction, 100 million won").
 *
 * An example is now only something a person would look for: the subject of a post, thread, paste, stream, recording,
 * clip or article ("Alex went live: Trade" → "Trade"), or the name of an account. Never:
 *   - an offer: a title (or, untitled, a first line) that says invite, referral or promo code or link, in the languages
 *     OpenVibe.Community's server/pastes/alike.js reads (#816), which folds such pastes into one card;
 *   - a title several rows share once codes and numbers are left out (what Community folds as alike, #811);
 *   - a row Community marks alike (`alike: { key, count }` on its activity, #819; feed_items.alike_key);
 *   - a code (4VVY5O, XXEPIX, 1000012166), an address (a link, an e-mail, a bare example.ai), a one-word test ("test",
 *     "hello", "A paste");
 *   - an AI or system line, or anything a signed-out person wrote in the last 24 hours.
 * At most one per author (every signed-out person is one author, as on Community). The viewer's first two languages
 * (Accept-Language) come first. When nothing is left the answer is empty and each site keeps its fixed examples.
 */
const DAY = 86_400_000;
const MAX = 8;
const KINDS = new Set(['post', 'paste', 'live', 'stream', 'video', 'clip', 'wiki', 'news']);
const ACCOUNT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

// Community's offer rule (server/pastes/alike.js OFFER, #816): its words in English, Spanish, Portuguese, Italian,
// French, German, Chinese, Japanese and Korean.
const OFFER = [
    /\b(?:invit(?:e|ation)s?|referr?als?|refer|ref|promo(?:tion(?:al)?)?|coupon|voucher|discount)[\s-]*(?:codes?|links?|urls?)\b/iu,
    /\b(?:c[oó]dig[oa]s?|codic[ei]|codes?|enlaces?|links?|liens?)\s+(?:(?:de|di|du)\s+|d['’]\s*)?(?:invit\w*|convit\w*|referid\w*|indica[cç]\w*|parrain\w*|promo\w*|referral|sconto|desconto|descuento)/iu,
    /\b(?:einladungs|empfehlungs|gutschein|promo|werbe|rabatt)-?(?:code|link)s?\b/iu,
    /(?:邀[请請]|推[荐薦广廣]|[优優]惠|招待|紹介|プロモ|クーポン|초대|추천인?|프로모션?|쿠폰)\s*(?:码|碼|[链鏈]接|[连連]结|コード|リンク|코드|링크)/u,
    /소개\S*(?:\s+\S+){0,3}?\s*(?:드립니다|드려요|지급|사례)/u,
];
const ADDRESS = [
    /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)/iu,
    /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+\.[\p{L}\p{N}.-]+/u,
    /(?<![\p{L}\p{N}.-])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[a-z]{2,24}(?![\p{L}\p{N}-]|\.[\p{L}\p{N}])/iu,
];
const TEST_WORDS = new Set(`test tests testing tested hello hallo hola hi hey yo asdf asdfgh qwerty foo bar baz lorem ipsum sample
 demo untitled blah ok okay ping check qa world a an the my new first post posts paste pastes thread picture video clip deal
 pictures photo photos videos clips stream streams recording recordings`.split(/\s+/));   // the feed's own stand-ins: "a stream", "A recording"
const LEAD = /^(?:(?:recording|clip|highlight|moment|replay|vod|coming up|live now|now live)\s*:\s*|.{1,80}?\swent live\s*:\s*)/iu;

const isOffer = (line) => OFFER.some((re) => re.test(line.normalize('NFKC').slice(0, 200)));
const isAddress = (s) => ADDRESS.some((re) => re.test(s));
const wordsOf = (s) => [...s.normalize('NFKC').matchAll(/[\p{L}\p{M}\p{N}_]+/gu)].map((m) => m[0]);
const isCode = (w) => (/^[\p{L}\p{N}]{4,}$/u.test(w) && /\p{N}/u.test(w) && /\p{L}/u.test(w)) || /^\p{Lu}{6,}$/u.test(w) || /^\p{N}{6,}$/u.test(w);
const isTest = (words) => words.every((w) => TEST_WORDS.has(w.toLowerCase().replace(/\d+$/, '')) || /^\p{N}+$/u.test(w));
/** The words two pastes alike share: no codes, no numbers, in order (Community folds such runs, #811). */
const likeKey = (s) => wordsOf(s).filter((w) => !/\p{N}/u.test(w) && !isCode(w)).map((w) => w.toLowerCase()).join(' ');

// Scripts written without spaces between words (a Korean name takes its particle: "민아의 사진"): there a name is found
// inside a word; elsewhere only as whole words, so "Al" is not in "Coral gardens".
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
/** True when `s` names the person: their name's words, in order, as whole words of it. */
function namesPerson(s, name) {
    const want = wordsOf(String(name || '')).map((w) => w.toLowerCase());
    if (!want.length) return false;
    if (UNSPACED.test(want.join(''))) return s.normalize('NFKC').toLowerCase().includes(want.join(' '));
    const have = wordsOf(s).map((w) => w.toLowerCase());
    for (let i = 0; i + want.length <= have.length; i++) if (want.every((w, j) => have[i + j] === w)) return true;
    return false;
}
// The counts the feed writes itself: "312 people watched a creator live" (sources.js), "3 people joined today".
const COUNT = /^\p{N}[\p{N},.]*\s+(?:person|people)\b/iu;

/** Words a person may be offered as an example, or null: nothing that is a code, an address, an offer or a test. */
function plain(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    const words = wordsOf(s);
    if (!words.length || !/\p{L}/u.test(s) || isTest(words) || isAddress(s) || isOffer(s) || words.some(isCode)) return null;
    return s;
}

/** A title as the subject a search can find: no lead-in ("Recording:", "Alex went live:"), the part before a dash, short. */
function subjectOf(title, actorName) {
    let s = String(title || '').replace(/\s+/g, ' ').trim();
    if (!plain(s)) return null;   // the whole title first: a code after the dash still makes it an advert
    s = s.replace(LEAD, '').split(/\s+[—–|]\s+|\s+-\s+/)[0].replace(/(?:…|\.\.\.|[\s,;:.!?-])+$/u, '').trim();
    // About the person, not a subject ("2 people watched Alex live", "Alex's Stream"): their name is its own example.
    if (actorName && namesPerson(s, actorName)) return null;
    if (COUNT.test(s)) return null;   // a count the feed wrote, not a subject ("3D printing guide" is one)
    if (s.length > 48) s = s.slice(0, 49).replace(/\s+\S*$/u, '');
    return s.length >= 2 ? plain(s) : null;
}

const HINTS = {
    es: ['el', 'los', 'las', 'del', 'y', 'con', 'para', 'una', 'por', 'que', 'calculadoras'],
    pt: ['do', 'da', 'dos', 'das', 'com', 'uma', 'não', 'às', 'em', 'ao', 'os', 'diário'],
    fr: ['le', 'les', 'des', 'du', 'et', 'avec', 'pour', 'une', 'au', 'sur'],
    it: ['il', 'di', 'gli', 'della', 'che', 'per', 'codice'],
    de: ['der', 'die', 'das', 'und', 'mit', 'für', 'ein', 'eine', 'ist', 'nicht'],
};
/** A title's language from its letters, and for Latin letters its small words; null when it has no letters. */
function langOf(s) {
    for (const [lang, re] of [['ko', /\p{Script=Hangul}/u], ['ja', /[\p{Script=Hiragana}\p{Script=Katakana}]/u], ['zh', /\p{Script=Han}/u],
        ['ru', /\p{Script=Cyrillic}/u], ['ar', /\p{Script=Arabic}/u], ['he', /\p{Script=Hebrew}/u], ['th', /\p{Script=Thai}/u],
        ['el', /\p{Script=Greek}/u], ['hi', /\p{Script=Devanagari}/u]]) if (re.test(s)) return lang;
    if (!/\p{Script=Latin}/u.test(s)) return null;
    const words = new Set(wordsOf(s).map((w) => w.toLowerCase()));
    let best = 'en', most = 0;
    for (const [lang, list] of Object.entries(HINTS)) {
        const n = list.filter((w) => words.has(w)).length;
        if (n > most) { best = lang; most = n; }
    }
    return best;
}

/** Accept-Language → the viewer's first two languages ("ko-KR,ko;q=0.9,en;q=0.8" → ['ko', 'en']), [] when unknown. */
function viewerLanguages(header) {
    const tags = String(header || '').slice(0, 300).split(',').map((part, i) => {
        const [tag, ...params] = part.trim().split(';');
        const q = params.map((p) => /^\s*q=([0-9.]+)\s*$/.exec(p)).find(Boolean);
        return { lang: tag.trim().toLowerCase().split('-')[0], q: q ? Number(q[1]) : 1, i };
    }).filter((t) => /^[a-z]{2,3}$/.test(t.lang) && t.q > 0).sort((a, b) => b.q - a.q || a.i - b.i);
    return [...new Set(tags.map((t) => t.lang))].slice(0, 2);
}

/**
 * The examples: [{ text, reason: 'title' | 'person' }], at most eight. `items`: [{ card, row }] newest first, the card as
 * cardOf drew it (its actor's current name) and the stored row (origin, subject, when).
 */
function searchExamples(items, { now = Date.now(), languages = [] } = {}) {
    const seen = new Map();
    for (const { card } of items) { const k = likeKey(card.title || ''); if (k) seen.set(k, (seen.get(k) || 0) + 1); }
    const authors = new Map();   // author → { text, reason, lang, order }: their newest subject, or their name
    for (const { card, row } of items) {
        const subject = String((row && row.actor_subject) || card.subject || '');
        const account = ACCOUNT.test(subject);
        const author = account ? subject : 'signed-out';
        const at = Date.parse(card.at || '');
        if (!account && !(Number.isFinite(at) && now - at >= DAY)) continue;
        if ((row && row.origin && row.origin !== 'user') || card.label === 'AI' || card.label === 'System' || !KINDS.has(card.kind)) continue;
        if (row && row.alike_key) continue;   // a paste Community marks alike (#819): one of many, never an example
        const name = account && card.actor ? card.actor.name : null;
        const had = authors.get(author);
        if (had && had.reason === 'title') continue;
        const title = (seen.get(likeKey(card.title || '')) || 0) < 3 && !isOffer(card.text || '') ? subjectOf(card.title, name) : null;
        if (title && ![...authors.values()].some((x) => x.text.toLowerCase() === title.toLowerCase())) {
            authors.set(author, { text: title, reason: 'title', lang: langOf(title), order: had ? had.order : authors.size });
        } else if (!had && name && plain(name)) {
            authors.set(author, { text: name, reason: 'person', lang: null, order: authors.size });
        }
    }
    const rank = (x) => { const i = languages.indexOf(x.lang); return i < 0 ? languages.length : i; };
    return [...authors.values()].sort((a, b) => rank(a) - rank(b) || a.order - b.order)
        .filter((x, i, all) => all.findIndex((y) => y.text.toLowerCase() === x.text.toLowerCase()) === i)
        .slice(0, MAX).map(({ text, reason }) => ({ text, reason }));
}

module.exports = { searchExamples, viewerLanguages, subjectOf, langOf, isOffer, KINDS };
