'use strict';
// Portability guard: no test may LOAD or START something from one person's home folder (a library required from a
// developer's checkout, a browser started from it, a file read from it, an environment variable whose default is
// there). Such a test passes on that one machine and skips, or checks nothing, everywhere else (CI included). A home
// path that is only text (a fixture folder, a sample cwd, a page that must not show one, a comment, a load shown as text
// inside a string) is fine. Source only: nothing found here is executed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');

// Keep the spelling split so this guard does not report its own examples.
const ROOTS = ['home', 'Users'];
const HOME = '[\'"`]/(?:' + ROOTS.join('|') + ')/'; // a string literal that starts in a home folder
// What loads or starts the path in its first argument: modules, files read, processes started.
const LOADERS = '(?:\\brequire(?:\\.resolve)?|\\bimport|\\breadFile(?:Sync)?|\\bcreateReadStream|\\breaddir(?:Sync)?|\\bexistsSync|\\bstat(?:Sync)?'
    + '|\\bspawn(?:Sync)?|\\bexecFile(?:Sync)?|\\bexecSync|(?<![.\\w])exec|\\bfork)\\s*\\(';
const ENV_DEFAULT = '\\bprocess\\.env(?:\\.\\w+|\\[[^\\]]+\\])\\s*(?:\\|\\||\\?\\?)\\s*';
// Before the path in a first argument: an environment variable it defaults, or path.join/resolve( it starts.
const FIRST = '\\s*(?:' + ENV_DEFAULT + ')?(?:path\\.(?:join|resolve)\\(\\s*)?';

const HOME_START = new RegExp('^/(?:' + ROOTS.join('|') + ')/');
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/**
 * The source as code only, every offset and line kept: comments are blanked, and so is the text of every string,
 * template and regular expression literal, except that a literal which starts in a home folder keeps that start (its
 * quote and /root/) so a load of it is still seen. A load written in a comment, or shown as text inside a string (a
 * code example, a page body), is then no load; a template's ${...} stays code.
 */
function codeOnly(source) {
    const out = source.split('');
    const n = source.length;
    const blank = (from, to) => { for (let k = from; k < Math.min(to, n); k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '; };
    const literal = (from, to, mayStartHome) => {
        const m = mayStartHome && HOME_START.exec(source.slice(from, to));
        blank(from + (m ? m[0].length : 0), to);
    };
    const holes = []; // brace depth at each open template ${
    let depth = 0;
    let prev = ''; // the last token of code: a word, or one punctuation character
    // From just after a backtick (or a ${...}'s closing brace) to the template's end or its next ${.
    const template = (from, first) => {
        let j = from;
        while (j < n) {
            if (source[j] === '\\') { j += 2; continue; }
            if (source[j] === '`') { literal(from, j, first); prev = 'x'; return j + 1; }
            if (source[j] === '$' && source[j + 1] === '{') { literal(from, j, first); holes.push(depth++); prev = '{'; return j + 2; }
            j++;
        }
        literal(from, n, first);
        prev = 'x';
        return n;
    };
    let i = 0;
    if (source.startsWith('#!')) { const e = source.indexOf('\n'); i = e < 0 ? n : e; blank(0, i); }
    while (i < n) {
        const ch = source[i];
        if (ch === '/' && source[i + 1] === '/') { const e = source.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
        if (ch === '/' && source[i + 1] === '*') { const e = source.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
        if (ch === '\'' || ch === '"') {
            let j = i + 1;
            while (j < n && source[j] !== ch && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
            literal(i + 1, Math.min(j, n), true);
            i = j + 1; prev = 'x'; continue;
        }
        if (ch === '`') { i = template(i + 1, true); continue; }
        if (ch === '/' && (prev === '' || (/^[\w$]/.test(prev) ? REGEX_AFTER_WORD.has(prev) : !')]}'.includes(prev)))) {
            let j = i + 1;
            let inClass = false;
            while (j < n && source[j] !== '\n' && (inClass || source[j] !== '/')) {
                if (source[j] === '\\') j++;
                else if (source[j] === '[') inClass = true;
                else if (source[j] === ']') inClass = false;
                j++;
            }
            if (j < n && source[j] === '/') { blank(i + 1, j); i = j + 1; prev = 'x'; continue; }
        }
        if (/[\w$]/.test(ch)) { let j = i; while (j < n && /[\w$]/.test(source[j])) j++; prev = source.slice(i, j); i = j; continue; }
        if (ch === '{') depth++;
        if (ch === '}') {
            if (holes.length && holes[holes.length - 1] === depth - 1) { holes.pop(); depth--; i = template(i + 1, false); continue; }
            depth--;
        }
        if (!/\s/.test(ch)) prev = ch;
        i++;
    }
    return out.join('');
}

/** Every line of a source that loads or starts something from a home folder, as [line, what], one entry a line. */
function homeLoads(original) {
    const source = codeOnly(original);
    const found = new Map();
    const at = (index, what) => { const line = source.slice(0, index).split('\n').length; if (!found.has(line)) found.set(line, what); };
    const scan = (re, what) => { for (const m of source.matchAll(re)) at(m.index, what); };
    // The first argument is what is loaded or started (later ones are its data: a --cwd for the program is only text).
    scan(new RegExp(LOADERS + FIRST + HOME, 'g'), 'loaded or started');
    scan(new RegExp('\\bfrom\\s+' + HOME, 'g'), 'imported');
    scan(new RegExp('\\bexecutablePath\\s*:\\s*' + HOME, 'g'), 'started');
    scan(new RegExp(ENV_DEFAULT + HOME, 'g'), 'an environment default');
    // A name given a home path, later loaded or started by that name.
    for (const m of source.matchAll(new RegExp('\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*' + HOME, 'g'))) {
        const name = m[1].replace(/\$/g, '\\$');
        const use = new RegExp('(?:' + LOADERS + FIRST + '|\\bexecutablePath\\s*:\\s*)' + name + '\\b');
        if (use.test(source.slice(m.index + m[0].length))) at(m.index, 'named, then loaded or started');
    }
    return [...found].sort((a, b) => a[0] - b[0]);
}

// The rule on examples, each one line: what must be caught, and the text that must not be.
const home = (root) => ['', root, 'dev', 'work', 'Other', 'node_modules', 'lib'].join('/');
const caught = [
    `let lib; try { lib = require('lib'); } catch { lib = require(process.env.LIB_MODULE || '${home('home')}'); }`,
    `const lib = require('${home('Users')}');`,
    `import lib from '${home('home')}';`,
    `const lib = await import('${home('home')}/index.js');`,
    `const page = fs.readFileSync('${home('home')}/page.html', 'utf8');`,
    `child_process.spawn('${home('home')}/chrome', ['--headless']);`,
    `const out = execFileSync("${home('home')}/bin/tool");`,
    `const browser = await chromium.launch({ executablePath: '${home('Users')}/Chrome' });`,
    `const CHROME = process.env.CHROME_BIN || '${home('home')}/chrome';`,
    `const CHROME = process.env['CHROME_BIN'] ?? \`${home('home')}/chrome\`;`,
    `const LIB = '${home('home')}'; const lib = require(LIB);`,
    `const page = fs.readFileSync(path.join('${home('home')}', 'page.html'), 'utf8');`,
    // A real load beside the things the lexer must step over: a comment with a quote, a regex with one, a division, a
    // template whose ${...} is code.
    `/* it's only a note */ const lib = require('${home('home')}');`,
    `const re = /'"/; const lib = require('${home('home')}');`,
    `const half = width / 2; const lib = require('${home('home')}');`,
    'const page = `${fs.readFileSync(\'' + home('home') + '/page.html\', \'utf8\')}`;',
    'const lib = require(`' + home('home') + '`);',
];
const textOnly = [
    `post('/api/v1/conductor', { folder: '${home('home')}', machine: NODE });`,
    `assert.strictEqual(env.HOME, '${home('home')}');`,
    `assert.ok(!r.text.includes('/${ROOTS[0]}/'), 'no local filesystem path on the page');`,
    `const OLD = '${home('home')}'; assert.strictEqual(moved(OLD), NEW);`,
    `const ls = await next.exec(['sh', '-c', 'ls -A /workspace ${home('home')} /tmp']);`,
    `const lib = require('./helpers/boot'); const cwd = '${home('home')}';`,
    `const cwd = '${home('home')}'; execFileSync(process.execPath, [file, '--cwd', cwd], { cwd: tmp });`,
    `execFileSync(process.execPath, [file, '--cwd', '${home('home')}']);`,
    `/^(.*)$/.exec('${home('home')}');`,
    // A comment or a code example shown as text names a load; it is not one.
    `// was: const lib = require('${home('home')}');`,
    `/* const lib = require('${home('home')}'); */`,
    `const lib = require('./helpers/boot'); // not require('${home('Users')}') any more`,
    `const shown = "const lib = require('${home('home')}');";`,
    'const shown = `import lib from \'' + home('home') + '\';`;',
    `res.send('<pre>const page = fs.readFileSync(' + JSON.stringify('${home('home')}') + ')</pre>');`,
    `const LIB = '${home('home')}'; // require(LIB) on the old setup`,
    `const re = /require\\('\\/${ROOTS[0]}\\//; assert.doesNotMatch(source, re);`,
];
// A portable reference is no home load either.
const portable = [
    `const lib = require(path.join(__dirname, 'helpers', 'boot'));`,
    `const lib = require(process.env.LIB_MODULE || 'openvibe-shared/browser-harness');`,
    `const CHROME = process.env.CHROME_BIN || h.findChrome();`,
    `const page = fs.readFileSync(path.join(os.homedir(), 'page.html'), 'utf8');`,
];
for (const line of caught) assert.equal(homeLoads(line).length, 1, 'caught: ' + line);
for (const line of textOnly) assert.deepEqual(homeLoads(line), [], 'only text: ' + line);
for (const line of portable) assert.deepEqual(homeLoads(line), [], 'portable: ' + line);
assert.deepEqual(homeLoads(`// don't load it from '${home('home')}'\nconst lib = require('${home('home')}');\n// require('${home('home')}')`).map(([n]) => n), [2],
    'a real load between two comments is found on its own line, and only it');
assert.deepEqual(homeLoads('const a = `line one\n${b}\nline three`;\nconst lib = require(\'' + home('home') + '\');').map(([n]) => n), [4],
    'lines inside a template are counted');
assert.deepEqual(homeLoads(`const x = 1;\nconst lib = require(\n    '${home('home')}',\n);`).map(([n]) => n), [2], 'a call over lines is found on its first line');

const root = __dirname;
const violations = [];
let scanned = 0;
let nonText = 0;
let symlinks = 0;
const decoder = new TextDecoder('utf-8', { fatal: true });
function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) { symlinks++; continue; } // never follow a path outside the test tree
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.isFile() || !/\.(?:c|m)?js$/.test(entry.name)) continue;
        const bytes = fs.readFileSync(full);
        let source;
        try {
            if (bytes.includes(0)) { nonText++; continue; }
            source = decoder.decode(bytes);
        } catch { nonText++; continue; }
        scanned++;
        for (const [line, what] of homeLoads(source)) violations.push('test/' + path.relative(root, full).split(path.sep).join('/') + ':' + line + ' ' + what);
    }
}
walk(root);
console.log('home-path guard: ' + scanned + ' scripts, ' + nonText + ' non-text, ' + symlinks + ' symlinks; ' + violations.length + ' loads from a home folder');
assert.ok(!violations.length, 'a test loads or starts something from a home folder (use a package, CHROME_BIN or openvibe-shared/browser-harness):\n' + violations.join('\n'));
