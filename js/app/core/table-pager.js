"use strict";
/* js/app/core/table-pager.js
   Long data tables show 15 rows per page, with a pager under the table.
   Works on every table.art-table inside .main without touching the page code:
   a MutationObserver re-applies it whenever a page renders or re-renders.
     - Only the view is paged: footers/totals still cover every row.
     - A detail row (class containing "-detail", e.g. product lots) stays on the
       same page as the row above it.
     - The page is kept across re-renders of the same table (an inline status
       change does not jump back to page 1); a filter that changes the row count
       goes back to page 1.
     - Opt out with class "pnl-table" or the attribute data-no-pager.
   Self-contained (IIFE) — it only touches the DOM, shares nothing. */
(function(){
  var SIZE = 15;
  var SKIP = '.pnl-table, [data-no-pager]';
  var DETAIL = '[class*="-detail"]';
  var state = {};   // table key -> { page, count }

  function isEn(){ return document.documentElement.lang === 'en'; }

  function injectCss(){
    if(document.getElementById('tblPagerCss')) return;
    var s = document.createElement('style');
    s.id = 'tblPagerCss';
    s.textContent =
      'table.art-table tr.pg-off{ display:none !important; }' +
      '.tbl-pager{ display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:4px; margin:8px 0 4px; font-size:13px; }' +
      '.tbl-pager .tbl-pager-info{ margin-right:auto; color:var(--c-muted); }' +
      '.tbl-pager button{ min-width:32px; padding:4px 8px; border-radius:8px; border:1px solid var(--c-border); background:var(--c-panel); color:var(--c-text); cursor:pointer; font:inherit; }' +
      '.tbl-pager button.active{ background:var(--c-text); color:var(--c-panel); border-color:var(--c-text); }' +
      '.tbl-pager button:disabled{ opacity:.4; cursor:default; }';
    document.head.appendChild(s);
  }

  // A main row plus the detail rows that follow it.
  function groupsOf(tbody){
    var groups = [], cur = null;
    Array.prototype.forEach.call(tbody.rows, function(tr){
      if(cur && tr.matches(DETAIL)) cur.push(tr);
      else { cur = [tr]; groups.push(cur); }
    });
    return groups;
  }
  function anchorOf(table){ return table.closest('.art-table-wrap') || table; }
  function pagerAfter(anchor){
    var n = anchor.nextElementSibling;
    return (n && n.classList.contains('tbl-pager')) ? n : null;
  }
  function keyOf(table){
    if(table.id) return '#' + table.id;
    var head = table.tHead ? table.tHead.textContent.replace(/\s+/g, ' ').trim() : '';
    var all = document.querySelectorAll('.main table.art-table');
    return head + '@' + Array.prototype.indexOf.call(all, table);
  }

  function pageButtons(page, pages){
    var out = [], from = Math.max(1, page - 2), to = Math.min(pages, from + 4);
    from = Math.max(1, to - 4);
    function b(p, label, extra){ out.push('<button type="button" data-p="' + p + '"' + (extra || '') + '>' + label + '</button>'); }
    b(1, '«', page === 1 ? ' disabled' : '');
    b(page - 1, '‹', page === 1 ? ' disabled' : '');
    for(var p = from; p <= to; p++) b(p, String(p), p === page ? ' class="active"' : '');
    b(page + 1, '›', page === pages ? ' disabled' : '');
    b(pages, '»', page === pages ? ' disabled' : '');
    return out.join('');
  }

  function apply(table){
    var tbody = table.tBodies[0];
    if(!tbody) return;
    var anchor = anchorOf(table);
    var pager = pagerAfter(anchor);
    var groups = groupsOf(tbody);
    if(groups.length <= SIZE){
      if(pager) pager.remove();
      Array.prototype.forEach.call(tbody.querySelectorAll('tr.pg-off'), function(tr){ tr.classList.remove('pg-off'); });
      return;
    }
    var key = keyOf(table);
    var st = state[key] || (state[key] = { page: 1, count: groups.length });
    // Same rows (or one deleted): stay on this page. Otherwise (filter): page 1.
    if(st.count !== groups.length && st.count - groups.length !== 1) st.page = 1;
    st.count = groups.length;
    var pages = Math.ceil(groups.length / SIZE);
    if(st.page > pages) st.page = pages;
    if(st.page < 1) st.page = 1;
    groups.forEach(function(g, gi){
      var off = Math.floor(gi / SIZE) + 1 !== st.page;
      g.forEach(function(tr){ if(tr.classList.contains('pg-off') !== off) tr.classList.toggle('pg-off', off); });
    });
    if(!pager){
      pager = document.createElement('div');
      pager.className = 'tbl-pager';
      anchor.parentNode.insertBefore(pager, anchor.nextSibling);
    }
    var a = (st.page - 1) * SIZE + 1, z = Math.min(groups.length, st.page * SIZE);
    var sig = st.page + '/' + pages + '/' + groups.length + '/' + (isEn() ? 'en' : 'th');
    if(pager.dataset.sig === sig) return;      // unchanged — no DOM write, no observer loop
    pager.dataset.sig = sig;
    var info = isEn()
      ? 'Page ' + st.page + ' / ' + pages + ' · ' + a + '–' + z + ' of ' + groups.length
      : 'หน้า ' + st.page + ' / ' + pages + ' · รายการ ' + a + '–' + z + ' จาก ' + groups.length;
    pager.innerHTML = '<span class="tbl-pager-info">' + info + '</span>' + pageButtons(st.page, pages);
  }

  function scan(root){
    // Pagers whose table is gone (re-rendered away) are dropped.
    Array.prototype.forEach.call(root.querySelectorAll('.tbl-pager'), function(pg){
      var prev = pg.previousElementSibling;
      var t = prev && (prev.matches('table.art-table') ? prev : prev.querySelector('table.art-table'));
      if(!t || t.matches(SKIP)) pg.remove();
    });
    Array.prototype.forEach.call(root.querySelectorAll('table.art-table'), function(table){
      if(table.matches(SKIP) || table.closest('.art-modal')) return;
      apply(table);
    });
  }

  function onClick(e){
    var btn = e.target.closest && e.target.closest('.tbl-pager button[data-p]');
    if(!btn || btn.disabled) return;
    var pager = btn.parentNode, prev = pager.previousElementSibling;
    var table = prev && (prev.matches('table.art-table') ? prev : prev.querySelector('table.art-table'));
    if(!table) return;
    var st = state[keyOf(table)];
    if(!st) return;
    st.page = parseInt(btn.dataset.p, 10) || 1;
    apply(table);
    if(prev.scrollTop) prev.scrollTop = 0;     // a scrolling wrapper starts at the top of the page
    var r = prev.getBoundingClientRect();
    if(r.top < 0) prev.scrollIntoView({ block: 'start' });
  }

  function init(){
    var main = document.querySelector('.main') || document.body;
    injectCss();
    scan(main);
    document.addEventListener('click', onClick);
    if(typeof MutationObserver === 'undefined') return;
    var scheduled = false;
    new MutationObserver(function(){
      if(scheduled) return;
      scheduled = true;
      window.requestAnimationFrame(function(){ scheduled = false; scan(main); });
    }).observe(main, { childList: true, subtree: true });
  }
  if(document.readyState === 'loading'){ document.addEventListener('DOMContentLoaded', init); }
  else { init(); }
})();
