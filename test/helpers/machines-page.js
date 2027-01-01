'use strict';
// Your machines (public/js/my/machines.js, and access.js when asked) on a tiny DOM, with the hub's answers given by the
// test: page({ answers, access, timers, src, jobs, search }): `jobs` adds the Jobs on all your machines box, `search` is the address's query. `answers(method, path, body)` may answer a value, an Error or a promise.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'public/js/my', f), 'utf8');
const SRC = read('machines.js');
const ACCESS = read('access.js');

class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this.listeners = {}; this._text = ''; this.disabled = false; this.checked = false; this.value = ''; this.parent = null; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'value') this.value = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...kids) { for (const k of kids) { const n = typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k; n.parent = this; this.children.push(n); } }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    replaceWith(n) { const p = this.parent; if (!p) return; const i = p.children.indexOf(this); p.children[i] = n; n.parent = p; }
    remove() { const p = this.parent; if (!p) return; const i = p.children.indexOf(this); if (i >= 0) p.children.splice(i, 1); }
    get childNodes() { return this.children.slice(); }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    fire(t, ev = {}) { (this.listeners[t] || []).forEach((fn) => fn(ev)); }
    focus() { Node.active = this; } select() {} play() { return Promise.resolve(); }
    contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
    click() { if (!this.disabled) this.fire('click', { preventDefault() {} }); }
    get classList() { const n = this; return { toggle: (c, on) => { n.className = on ? `${n.className} ${c}` : n.className.replace(c, ''); }, contains: (c) => n.className.split(' ').includes(c) }; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all(pred, out); } return out; }
    querySelectorAll(sel) {
        if (sel === '.mc-role-set input') return this.all((n) => n.tagName === 'INPUT' && n.parent && n.parent.className === 'mc-role' && n.parent.parent && n.parent.parent.className.split(' ').includes('mc-role-set'));
        if (sel === '.mc-role input') return this.all((n) => n.tagName === 'INPUT' && n.parent && n.parent.className === 'mc-role');
        if (sel === 'input') return this.all((n) => n.tagName === 'INPUT');
        if (sel === '[data-machine]') return this.all((n) => n.getAttribute('data-machine') != null);
        if (sel === '.mc-role-input') return this.all((n) => n.tagName === 'INPUT' && String(n.className || '').split(' ').includes('mc-role-input'));
        return [];
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function page({ answers, access = false, realTimers = false, src = SRC, accessSrc = ACCESS, jobs = false, search = '' }) {
    const ids = { 'mc-list': new Node('div'), 'mc-status': new Node('p'), 'mc-pair': new Node('div'), 'mc-pair-btn': new Node('button'), settings: new Node('h2') };
    ids['mc-pair'].hidden = true;
    if (jobs) { ids['mc-jobs-all'] = new Node('div'); ids['mc-jobs-all'].hidden = true; }
    Node.active = null;   // the focus, one page at a time
    const calls = [];
    const heard = {};
    const hear = { addEventListener: (t, fn) => { (heard[t] = heard[t] || []).push(fn); } };
    let timers = [];
    const sandbox = {
        window: hear,
        document: { ...hear, hidden: false, get activeElement() { return Node.active; }, getElementById: (id) => ids[id] || null, createElement: (t) => new Node(t), querySelectorAll: (sel) => (sel === '[data-machine]' ? ids['mc-list'].all((n) => n.getAttribute('data-machine')) : []) },
        console, Date, Number, String, Set, Math, JSON, Promise, URLSearchParams, location: { search },
        navigator: { clipboard: { writeText: async () => {} } },
        setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: () => { timers = []; },
        setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {},
        apiFetch: async (p, o = {}) => { calls.push([o.method || 'GET', p, o.body ? JSON.parse(o.body) : null]); const a = await answers(o.method || 'GET', p, o.body ? JSON.parse(o.body) : null); if (a instanceof Error) throw a; return a; },
    };
    if (realTimers) Object.assign(sandbox, { setTimeout, clearTimeout });
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    if (access) vm.runInContext(accessSrc, sandbox);
    return { ids, sandbox, calls, leave: (t) => (heard[t] || []).map((fn) => fn({})), tick: async () => { await Promise.all(timers.map((fn) => fn())); } };
}

module.exports = { Node, page, SRC, ACCESS };
