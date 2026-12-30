/* OpenVibe.Network's home: "Right now" keeps its live rail, and what is new under it is a glimpse of the same feed as the
   menu's Feed and Community's Pulse (12-12, the owner, UI note 572: "pulse/feed should be same"; plan 10k): the shared
   component (openvibe-shared/ov-home.js, OpenVibeHome.feed with glimpse) on Network's own feed (/api/frame/feed). The
   script is asked for only when the section comes within 800 px; the parts the server drew (recordings, screenshots,
   posts and jobs, with their phone tabs) stay for a reader without script, and stay if the feed does not answer. */
(function () {
  'use strict';
  var section = document.querySelector('section.now');
  if (!section) return;
  var parts = function () { return section.querySelectorAll('.now-tab-r, .now-tabs, [data-now-part]'); };
  var on = false;

  function token() {
    var m = String(document.cookie || '').match(/(?:^|;\s*)ov_token=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : null;
  }
  // "More of the feed": the menu on its Feed door, where the whole feed is on every site; else Pulse, the same feed as a page.
  function more() {
    var burger = document.getElementById('openvibe-burger');
    if (!burger) { location.href = 'https://openvibe.community/pulse'; return; }
    burger.click();
    var tries = 0;
    (function pick() {
      var tab = document.querySelector('.ovs-starttabs .ovs-tab[data-tab="feed"]');
      if (tab) { tab.click(); return; }
      if (++tries < 20) setTimeout(pick, 50); else location.href = 'https://openvibe.community/pulse';
    })();
  }
  // Folded far below the first screen (server/home/render.js FOLD_FIRST), the section is filled when it opens: the script
  // may come first, the glimpse waits for its block.
  var draw = window.OVFold ? window.OVFold.later(section, 'glimpse', glimpse) : glimpse;
  function glimpse() {
    var H = window.OpenVibeHome;
    if (on || !H || typeof H.feed !== 'function' || H.glimpse !== true) return;
    on = true;
    var box = document.createElement('div');
    box.className = 'nw-now-glimpse';
    box.style.marginTop = '14px';
    box.hidden = true;
    var first = parts()[0];
    section.insertBefore(box, first || null);
    var wide = window.matchMedia && window.matchMedia('(min-width: 1100px)').matches;
    var mid = window.matchMedia && window.matchMedia('(min-width: 700px)').matches;
    try {
      H.feed(box, {
        frameBase: '/api/frame',
        token: token(),
        user: null,
        sibling: function (name) { return '/shared/' + name; },
        glimpse: wide ? 4 : (mid ? 3 : 3),
        moreLabel: 'More of the feed',
        moreHref: 'https://openvibe.community/pulse',
        onMore: more,
        mountIcons: function (scope) { try { if (window.OpenVibeIcons) window.OpenVibeIcons.mount(scope); } catch (e) { /* marks stay letters */ } },
        feedMissing: function () { box.remove(); },
      });
      // The cards replace the server's parts once the first of them is on the list.
      var shown = function () {
        if (!box.querySelector('.ovfd-card, .ovfd-post')) return false;
        box.hidden = false;
        // A glimpse has no filters; Shared 4.413's chip bar keeps display:flex over [hidden] (fixed in 4.414.0).
        Array.prototype.forEach.call(box.querySelectorAll('.ovfd-chips[hidden], .ovfd-examples[hidden]'), function (n) { n.style.display = 'none'; });
        Array.prototype.forEach.call(parts(), function (n) { n.style.display = 'none'; });   // grids and tabs beat [hidden]
        return true;
      };
      if (!shown() && typeof MutationObserver === 'function') {
        var mo = new MutationObserver(function () { if (shown()) mo.disconnect(); });
        mo.observe(box, { childList: true, subtree: true });
        setTimeout(function () { mo.disconnect(); }, 15000);
      }
    } catch (e) { box.remove(); }
  }
  function load() {
    if (window.OpenVibeHome) { draw(); return; }
    var sc = document.querySelector('script[data-ov-home]');
    if (!sc) { sc = document.createElement('script'); sc.src = '/shared/ov-home.js'; sc.async = true; sc.setAttribute('data-ov-home', '1'); document.head.appendChild(sc); }
    sc.addEventListener('load', draw, { once: true });
  }
  if (typeof IntersectionObserver !== 'function') { load(); return; }
  var io = new IntersectionObserver(function (es) {
    if (es.some(function (e) { return e.isIntersecting; })) { io.disconnect(); load(); }
  }, { rootMargin: '800px 0px' });
  io.observe(section);
})();
