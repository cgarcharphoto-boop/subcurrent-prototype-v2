// Live pages for the owner portal, and the fan-artist features in the fan app.
// Loaded by connect.js once the API answers; it talks to the app only through
// window.SCX (connect.js's API helpers and state) and the DOM, like
// connect.js does, so a regenerated index.html doesn't break it.
//
// Owner portal: Show P&L and Company P&L from the real books (with the venue
// fee), Ticketing (deal, fan fee, orders, refunds, box office, comps, cancel),
// Reconcile, CRM, and Artists (codes, Track ID and question inboxes, set times).
// Fan app: Track ID and artist links on show pages, artist pages with Ask the
// artist, "From the artists" in the feed, artists in Messages, and the artist
// sign-in and dashboard on the Profile tab.
(function () {
  'use strict';
  var X = window.SCX;
  if (!X || window.SCXF) return;
  var esc = X.esc;

  var css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = 'scx.css?v=1';
  document.head.appendChild(css);

  // ---------- helpers ----------
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function load(k) { try { return JSON.parse(localStorage.getItem('sc_' + k) || 'null'); } catch (e) { return null; } }
  function save(k, v) { try { v == null ? localStorage.removeItem('sc_' + k) : localStorage.setItem('sc_' + k, JSON.stringify(v)); } catch (e) {} }
  function usd(c, exact) {
    c = c || 0;
    var a = Math.abs(c) / 100;
    var s = a.toLocaleString('en-US', { minimumFractionDigits: exact || a % 1 ? 2 : 0, maximumFractionDigits: 2 });
    return (c < 0 ? '\u2212$' : '$') + s;
  }
  function centsIn(v) {
    var n = parseFloat(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
    return isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
  }
  function day(d) { return d ? X.mtz(d, { month: 'short', day: 'numeric', year: new Date(d).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : ''; }
  function stamp(d) { return d ? X.mtz(d, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; }
  function ago(d) {
    if (!d) return 'Never';
    var s = (Date.now() - new Date(d)) / 1000;
    if (s < 60) return 'Just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 86400 * 30) return Math.floor(s / 86400) + 'd ago';
    return day(d);
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many || one + 's'); }
  function toast(m, bad) { X.toast(m, bad); }
  function oapi(path, opts) { return X.ownerApi(path, opts); }
  function chip(text, tone) { return '<span class="chip scx-' + (tone || 'plain') + '">' + esc(text) + '</span>'; }
  function busy(btn, on, label) {
    if (!btn) return;
    if (on) { btn.setAttribute('data-label', btn.innerHTML); btn.disabled = true; if (label) btn.textContent = label; }
    else { btn.disabled = false; if (btn.hasAttribute('data-label')) btn.innerHTML = btn.getAttribute('data-label'); }
  }
  // Two taps for anything that moves money or can't be undone.
  function armed(btn, prompt) {
    if (btn.hasAttribute('data-armed')) { btn.removeAttribute('data-armed'); return true; }
    btn.setAttribute('data-armed', '1');
    btn.setAttribute('data-was', btn.textContent);
    btn.textContent = prompt;
    setTimeout(function () { if (btn.isConnected && btn.hasAttribute('data-armed')) { btn.removeAttribute('data-armed'); btn.textContent = btn.getAttribute('data-was'); } }, 4500);
    return false;
  }
  function download(path, name) {
    var o = X.owner();
    if (!o) return toast('Sign in first.', true);
    fetch(X.API_BASE + path, { headers: { Authorization: 'Bearer ' + o.token } }).then(function (r) {
      if (!r.ok) throw new Error('Download failed (' + r.status + ')');
      return r.blob();
    }).then(function (b) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    }).catch(function (e) { toast(e.message, true); });
  }
  // RFC 4180-ish CSV: quoted fields, doubled quotes, commas and newlines inside quotes.
  function parseCsv(text) {
    var rows = [], row = [], f = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (q) {
        if (ch === '"' && text[i + 1] === '"') { f += '"'; i++; }
        else if (ch === '"') q = false;
        else f += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { row.push(f); f = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(f); f = '';
        if (row.some(function (c) { return c.trim(); })) rows.push(row);
        row = [];
      } else f += ch;
    }
    row.push(f);
    if (row.some(function (c) { return c.trim(); })) rows.push(row);
    return rows;
  }
  var ICONS = {
    tix: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5A1.5 1.5 0 0 1 5.5 6h13A1.5 1.5 0 0 1 20 7.5V10a2 2 0 0 0 0 4v2.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 16.5V14a2 2 0 0 0 0-4z"></path><path d="M14 6v12" stroke-dasharray="2 2"></path></svg>',
    recon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4 4 10-10"></path><path d="M4 20h16"></path></svg>',
    crm: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect><circle cx="9" cy="11" r="2.5"></circle><path d="M5.5 17c.7-1.8 2-2.7 3.5-2.7s2.8.9 3.5 2.7M14.5 9.5h3.5M14.5 13h3"></path></svg>',
    artists: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V6l10-2v12"></path><circle cx="6.5" cy="18" r="2.5"></circle><circle cx="16.5" cy="16" r="2.5"></circle></svg>',
  };

  // =====================================================================
  //  OWNER PORTAL
  // =====================================================================
  var OP = { page: null, demo: {}, show: load('op_show'), crm: { segment: 'all', q: '', sort: 'recent', tag: '' }, data: {} };
  var NAV = [
    { page: 'tix', label: 'Ticketing', after: 'door' },
    { page: 'recon', label: 'Reconcile', after: 'company' },
    { page: 'crm', label: 'CRM', before: 'fans' },
    { page: 'artists', label: 'Artists', after: 'fans' },
  ];
  var LIVE_OVER = { pnl: 1, company: 1 }; // the generated pages these replace

  function mountNav() {
    var nav = $('#ownerNav');
    if (!nav) return false;
    NAV.forEach(function (n) {
      if (nav.querySelector('[data-scx-op="' + n.page + '"]')) return;
      var ref = nav.querySelector('.nav[data-v="' + (n.after || n.before) + '"]');
      var b = document.createElement('button');
      b.className = 'nav';
      b.setAttribute('data-scx-op', n.page);
      b.innerHTML = ICONS[n.page] + esc(n.label);
      if (ref) ref.insertAdjacentElement(n.after ? 'afterend' : 'beforebegin', b);
      else nav.appendChild(b);
    });
    return true;
  }
  function markNav() {
    $$('#ownerNav .nav').forEach(function (b) {
      var mine = b.getAttribute('data-scx-op') === OP.page || (OP.page && LIVE_OVER[OP.page] && b.getAttribute('data-v') === OP.page);
      if (mine) b.setAttribute('aria-current', 'page');
      else if (OP.page) b.removeAttribute('aria-current');
    });
  }
  function root() {
    var main = $('#ownerMain');
    if (!main) return null;
    var r = $('#scx-op', main);
    if (!r) { main.innerHTML = '<div id="scx-op" class="scx-op"></div>'; r = $('#scx-op', main); main.scrollTop = 0; }
    return r;
  }
  function go(page) {
    OP.page = page;
    markNav();
    var r = root();
    if (!r) return;
    r.setAttribute('data-page', page);
    if (!X.owner()) return paintLogin(r);
    PAGES[page](r);
  }
  function paintLogin(r) {
    r.innerHTML = head('Sign in to see the real numbers', 'These pages read and change the live books, ticketing and CRM. Sign in with the owner account.') +
      '<section class="panel t3 scx-login"><label class="field"><span class="lbl">Owner email</span><input class="input" id="scx-o-email" type="email" autocomplete="username"></label>' +
      '<label class="field"><span class="lbl">Password</span><input class="input" id="scx-o-pass" type="password" autocomplete="current-password"></label>' +
      '<button class="btn primary" data-scx-o="login">Sign in</button></section>';
  }
  function head(title, sub, actions) {
    return '<div class="page-h"><div><h1>' + esc(title) + '</h1>' + (sub ? '<p>' + sub + '</p>' : '') + '</div>' + (actions ? '<div class="row">' + actions + '</div>' : '') + '</div>';
  }
  function kpi(label, value, sub, tone) {
    return '<div class="kpi t3"><span class="kpi-l">' + esc(label) + '</span><b class="num' + (tone ? ' scx-t-' + tone : '') + '">' + value + '</b>' + (sub ? '<span class="kpi-s">' + sub + '</span>' : '') + '</div>';
  }
  function fail(r, e) {
    var box = r.querySelector('[data-scx-body]') || r;
    box.innerHTML = '<section class="panel t3"><p class="scx-t-bad">Couldn\u2019t load this: ' + esc(e.message) + '</p><button class="btn ghost sm" data-scx-o="retry">Try again</button></section>';
  }

  // Shows, for the pickers. Most recent first, upcoming at the top.
  function shows(force) {
    if (OP.data.shows && !force) return Promise.resolve(OP.data.shows);
    return oapi('/owner/events').then(function (l) {
      var now = Date.now();
      l.sort(function (a, b) {
        var fa = new Date(a.startAt) > now, fb = new Date(b.startAt) > now;
        if (fa !== fb) return fa ? -1 : 1;
        return fa ? new Date(a.startAt) - new Date(b.startAt) : new Date(b.startAt) - new Date(a.startAt);
      });
      OP.data.shows = l;
      return l;
    });
  }
  function pickShow(list) {
    if (!list.length) return null;
    var hit = list.filter(function (e) { return e.slug === OP.show; })[0];
    if (!hit) { hit = list.filter(function (e) { return e.status !== 'draft'; })[0] || list[0]; OP.show = hit.slug; save('op_show', OP.show); }
    return hit;
  }
  function picker(list, cur) {
    var now = Date.now();
    var opt = function (e) { return '<option value="' + esc(e.slug) + '"' + (e.slug === cur.slug ? ' selected' : '') + '>' + esc(e.title + ', ' + day(e.startAt) + (e.status === 'draft' ? ' (draft)' : e.status === 'cancelled' ? ' (cancelled)' : '')) + '</option>'; };
    var up = list.filter(function (e) { return new Date(e.startAt) > now; }), past = list.filter(function (e) { return new Date(e.startAt) <= now; });
    return '<div class="pl-pick"><select class="input" data-scx-pick aria-label="Pick a show">' +
      (up.length ? '<optgroup label="Upcoming">' + up.map(opt).join('') + '</optgroup>' : '') +
      (past.length ? '<optgroup label="Past shows">' + past.map(opt).join('') + '</optgroup>' : '') + '</select></div>';
  }

  // ---------- Show P&L (live) ----------
  function pagePnl(r) {
    r.innerHTML = head('Show P&L', 'Every dollar in and out of one show, from the real books: ticket sales, the fan fees we keep, the venue\u2019s fee, card processing, costs and crew.',
      chip('Live numbers', 'good') + '<button class="btn ghost" data-scx-o="demo">Demo numbers</button><button class="btn ghost" data-scx-o="pnl-csv">Export CSV</button>') + '<div data-scx-body><p class="muted">Loading\u2026</p></div>';
    shows().then(function (list) {
      var cur = pickShow(list);
      if (!cur) { r.querySelector('[data-scx-body]').innerHTML = '<section class="panel t3"><p>No shows yet. Publish one from New show and its P&L starts here.</p></section>'; return; }
      return Promise.all([oapi('/owner/books/pnl?event=' + encodeURIComponent(cur.slug)), oapi('/owner/shows/' + encodeURIComponent(cur.slug))]).then(function (d) {
        if (OP.page !== 'pnl') return;
        paintPnl(r, list, cur, d[0], d[1]);
      });
    }).catch(function (e) { fail(r, e); });
  }
  function line(label, cents, opts) {
    opts = opts || {};
    return '<tr class="' + (opts.cls || '') + '"><td>' + label + '</td><td class="r num' + (cents < 0 ? ' scx-t-bad' : '') + '">' + (opts.blank ? '' : usd(cents, true)) + '</td></tr>';
  }
  function paintPnl(r, list, cur, p, t) {
    var costs = p.venue.total + p.processing.total + p.expenses.total + p.labor.total;
    var margin = p.revenue.gross ? Math.round((p.net / p.revenue.gross) * 1000) / 10 : 0;
    var d = t.deal;
    var tiers = Object.keys(p.revenue.tickets).map(function (k) { return line('<span class="ind">' + esc(k) + '</span>', p.revenue.tickets[k]); }).join('');
    var cats = Object.keys(p.expenses.byCategory).map(function (k) { return line('<span class="ind">' + esc(k.charAt(0).toUpperCase() + k.slice(1)) + '</span>', -p.expenses.byCategory[k]); }).join('');
    r.querySelector('[data-scx-body]').innerHTML = picker(list, cur) +
      '<div class="kpis">' + kpi('Gross', usd(p.revenue.gross), p.revenue.sold + ' tickets') + kpi('Venue fee', usd(p.venue.total), d.venueFeePct ? usd(d.venueFeeCents) + ' + ' + d.venueFeePct + '% of tickets' : d.venueFeeCents ? 'Flat' : 'Not set yet', d.venueFeeCents || d.venueFeePct ? '' : 'warn') +
        kpi('Other costs', usd(costs - p.venue.total), 'Costs, crew, card fees') + kpi('Net', usd(p.net), margin + '% margin', p.net < 0 ? 'bad' : 'good') + '</div>' +
      '<div class="grid-2"><section class="panel t3"><div class="panel-h"><h2>Gross to net</h2>' + (p.processing.estimatedOrders ? '<span class="small muted">Card fees estimated on ' + plural(p.processing.estimatedOrders, 'order') + '</span>' : '') + '</div>' +
        '<div class="table-wrap"><table class="crm scx-lines"><tbody>' +
        line('<b>Ticket sales</b>', p.revenue.face, { cls: 'grp' }) + tiers +
        line('Service fees fans paid', p.revenue.fees) +
        line('<b>Gross revenue</b>', p.revenue.gross, { cls: 'tot' }) +
        line('Venue fee' + (d.venueFeePct ? ' <span class="small muted">' + usd(d.venueFeeCents) + ' flat + ' + d.venueFeePct + '% of ' + usd(p.revenue.face) + '</span>' : ''), -p.venue.total) +
        line('Card processing' + (p.processing.estimatedOrders ? ' <span class="small muted">estimated</span>' : ''), -p.processing.total) +
        (cats ? line('<b>Costs</b>', -p.expenses.total, { cls: 'grp' }) + cats : line('Costs <span class="small muted">none logged</span>', 0)) +
        line('Crew labor <span class="small muted">' + p.labor.hours + ' h</span>', -p.labor.total) +
        line('<b>Net</b>', p.net, { cls: 'tot' }) +
        (p.revenue.refunds ? line('<span class="small muted">Refunded so far (already out of the lines above)</span>', p.revenue.refunds, { cls: 'note' }) : '') +
        '</tbody></table></div>' +
        (p.labor.unrated.length ? '<p class="small scx-t-warn">No pay rate on the roster for ' + esc(p.labor.unrated.join(', ')) + '. Their hours cost $0 here.</p>' : '') + '</section>' +
      '<div class="scx-col">' + dealPanel(d, cur) +
        '<section class="panel t3"><div class="panel-h"><h2>Log a cost</h2></div><div class="scx-form">' +
        '<label class="field"><span class="lbl">Paid to</span><input class="input" id="scx-x-vendor" placeholder="Who you paid"></label>' +
        '<label class="field"><span class="lbl">Category</span><select class="input" id="scx-x-cat">' + ['talent', 'production', 'security', 'marketing', 'rider', 'travel', 'staffing', 'rentals', 'other'].map(function (c) { return '<option>' + c + '</option>'; }).join('') + '</select></label>' +
        '<label class="field"><span class="lbl">Amount</span><input class="input" id="scx-x-amt" inputmode="decimal" placeholder="$0"></label>' +
        '<button class="btn primary" data-scx-o="addcost">Add to this show</button></div></section></div></div>';
  }
  function dealPanel(d, cur) {
    return '<section class="panel t3"><div class="panel-h"><h2>Venue deal</h2><span class="small muted">' + esc(cur.title) + '</span></div>' +
      '<p class="small muted">The venue\u2019s fee is in every P&L: a flat rent, a share of ticket sales (face value, never the fan fee), or both.</p><div class="scx-form scx-2">' +
      '<label class="field"><span class="lbl">Flat fee</span><input class="input" id="scx-v-flat" inputmode="decimal" value="' + (d.venueFeeCents ? (d.venueFeeCents / 100) : '') + '" placeholder="$0"></label>' +
      '<label class="field"><span class="lbl">Share of tickets</span><input class="input" id="scx-v-pct" inputmode="numeric" value="' + (d.venueFeePct || '') + '" placeholder="0%"></label></div>' +
      '<p class="small">The venue is owed <b class="num">' + usd(d.venueOwes.total, true) + '</b> so far' + (d.venueOwes.pct ? ' (' + usd(d.venueOwes.flat) + ' + ' + usd(d.venueOwes.share, true) + ')' : '') + '.</p>' +
      '<button class="btn primary" data-scx-o="savedeal">Save the venue deal</button></section>';
  }

  // ---------- Company P&L (live) ----------
  function pageCompany(r) {
    r.innerHTML = head('Company P&L', 'Gross to net for the whole company from the real books, show by show, with every venue fee and the overhead no show carries.',
      chip('Live numbers', 'good') + '<button class="btn ghost" data-scx-o="demo">Demo numbers</button><button class="btn ghost" data-scx-o="co-csv">Export CSV</button>') + '<div data-scx-body><p class="muted">Loading\u2026</p></div>';
    oapi('/owner/books/cockpit').then(function (c) { if (OP.page === 'company') paintCompany(r, c); }).catch(function (e) { fail(r, e); });
  }
  function paintCompany(r, c) {
    var co = c.company, rows = c.perEvent.slice().reverse();
    var margin = co.gross ? Math.round((co.net / co.gross) * 1000) / 10 : 0;
    var costs = function (e) { return e.expenses + e.labor + (e.processing || 0); };
    var max = Math.max.apply(null, [1].concat(c.perEvent.map(function (e) { return Math.abs(e.net); })));
    var hasNeg = c.perEvent.some(function (e) { return e.net < 0; });
    var zero = hasNeg ? 50 : 100;
    var bars = c.perEvent.slice(-24).map(function (e) {
      var h = (Math.abs(e.net) / max) * (hasNeg ? 50 : 100);
      var tip = '<b>' + esc(e.title) + ', ' + esc(day(e.startAt)) + '</b><span><i class="sw ' + (e.net < 0 ? 'neg' : 'pos') + '"></i>Net<em>' + usd(e.net) + '</em></span><span class="tn">Gross ' + usd(e.gross) + ', venue ' + usd(e.venue || 0) + '</span>';
      return '<div class="ch-col" tabindex="0" data-tip="' + esc(tip) + '" aria-label="' + esc(e.title + ', net ' + usd(e.net)) + '"><div class="ch-bar ' + (e.net < 0 ? 'neg' : 'pos') + '" style="top:' + (e.net < 0 ? zero : zero - h) + '%;height:' + Math.max(0.6, h) + '%"></div></div>';
    }).join('');
    r.querySelector('[data-scx-body]').innerHTML =
      '<div class="kpis">' + kpi('Gross revenue', usd(co.gross), plural(co.events, 'show')) + kpi('Fan fees kept', usd(co.fees || 0), 'Our service fee') + kpi('Venue fees', usd(co.venue || 0), 'Every show\u2019s venue deal') +
        kpi('Costs and crew', usd(co.expenses + co.labor + (co.processing || 0)), 'Incl. card processing') + kpi('Net profit', usd(co.net), margin + '% margin', co.net < 0 ? 'bad' : 'good') + kpi('Cash position', usd(c.cash.position), usd(c.cash.netCollected) + ' kept, ' + usd(c.cash.refunded) + ' refunded') + '</div>' +
      (c.perEvent.length ? '<section class="panel t3"><div class="panel-h"><h2>Net profit per show</h2><span class="small muted">' + c.perEvent.filter(function (e) { return e.net > 0; }).length + ' of ' + c.perEvent.length + ' made money</span></div>' +
        '<div class="chart" role="group" aria-label="Net profit per show"><div class="ch-legend"><span class="lg"><i class="sw pos"></i>Profit</span><span class="lg"><i class="sw neg"></i>Loss</span></div>' +
        '<div class="ch-plot" style="--h:180px"><div class="ch-gl zero" style="top:' + zero + '%"><span class="num">$0</span></div><div class="ch-gl" style="top:0%"><span class="num">' + usd(max) + '</span></div>' + (hasNeg ? '<div class="ch-gl" style="top:100%"><span class="num">' + usd(-max) + '</span></div>' : '') +
        '<div class="ch-cols">' + bars + '</div></div></div></section>' : '') +
      '<section class="panel t3"><div class="panel-h"><h2>Every show</h2></div><div class="table-wrap"><table class="crm"><thead><tr><th>Show</th><th class="h">Sold</th><th class="r">Gross</th><th class="r">Venue fee</th><th class="r h">Costs</th><th class="r">Net</th></tr></thead><tbody>' +
        rows.map(function (e) {
          return '<tr data-scx-o="toshow" data-v="' + esc(e.slug) + '" tabindex="0"><td><b>' + esc(e.title) + '</b><span class="sub">' + esc(day(e.startAt)) + (e.status === 'cancelled' ? ', cancelled' : '') + '</span></td><td class="num h">' + e.sold + '</td><td class="r num">' + usd(e.gross) + '</td><td class="r num">' + usd(-(e.venue || 0)) + '</td><td class="r num h">' + usd(-costs(e)) + '</td><td class="r num ' + (e.net < 0 ? 'scx-t-bad' : '') + '">' + usd(e.net) + '</td></tr>';
        }).join('') +
        (c.unassigned.net ? '<tr class="note"><td>Company overhead <span class="sub">Costs and crew not tied to a show</span></td><td class="h"></td><td></td><td></td><td class="r num h">' + usd(c.unassigned.net) + '</td><td class="r num">' + usd(c.unassigned.net) + '</td></tr>' : '') +
        '<tr class="tot"><td><b>Company</b></td><td class="num h">' + co.sold + '</td><td class="r num">' + usd(co.gross) + '</td><td class="r num">' + usd(-(co.venue || 0)) + '</td><td class="r num h">' + usd(-(co.expenses + co.labor + (co.processing || 0))) + '</td><td class="r num">' + usd(co.net) + '</td></tr>' +
        '</tbody></table></div>' + (c.laborUnrated.length ? '<p class="small scx-t-warn">No pay rate for ' + esc(c.laborUnrated.join(', ')) + ', so owed crew pay is understated.</p>' : '') + '</section>';
  }

  // ---------- Ticketing ----------
  function pageTix(r) {
    r.innerHTML = head('Ticketing', 'Subcurrent is the ticket outlet: fans buy in the app and pay a service fee we keep. Orders, refunds, walk-ups, comps and cancelling live here.') + '<div data-scx-body><p class="muted">Loading\u2026</p></div>';
    shows().then(function (list) {
      var cur = pickShow(list);
      if (!cur) { r.querySelector('[data-scx-body]').innerHTML = '<section class="panel t3"><p>No shows yet.</p></section>'; return; }
      return oapi('/owner/shows/' + encodeURIComponent(cur.slug)).then(function (t) { if (OP.page === 'tix') { OP.data.tix = t; paintTix(r, list, cur, t); } });
    }).catch(function (e) { fail(r, e); });
  }
  function paintTix(r, list, cur, t) {
    var ev = t.event, d = t.deal, cancelled = ev.status === 'cancelled';
    var paid = t.orders.filter(function (o) { return o.status === 'paid'; });
    var sold = t.tiers.reduce(function (n, x) { return n + x.sold; }, 0), cap = t.tiers.reduce(function (n, x) { return n + x.capacity; }, 0);
    var fees = paid.reduce(function (n, o) { return n + o.feeCents; }, 0);
    var tierOpts = t.tiers.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(x.name + ' (' + usd(x.priceCents) + ', ' + (x.capacity - x.sold) + ' left)') + '</option>'; }).join('');
    var ex = d.example;
    r.querySelector('[data-scx-body]').innerHTML = picker(list, cur) +
      (cancelled ? '<div class="scx-banner scx-bad-b" role="status"><b>Cancelled ' + esc(day(ev.cancelledAt)) + '.</b> ' + esc(ev.cancelReason || '') + ' Every paid order was refunded.</div>' : '') +
      '<div class="kpis">' + kpi('Sold', sold + ' / ' + cap, Math.round((sold / Math.max(1, cap)) * 100) + '% of capacity') + kpi('Paid orders', String(paid.length), plural(t.orders.filter(function (o) { return o.status === 'refunded'; }).length, 'refund')) +
        kpi('Fan fees kept', usd(fees, true), (d.fanFeeBps / 100) + '% + ' + usd(d.fanFeeCents, true) + ' a ticket') + kpi('Card checkout', t.cardsLive ? 'Live' : 'Test mode', t.cardsLive ? 'Stripe Checkout' : 'Payments simulated', t.cardsLive ? 'good' : 'warn') + '</div>' +
      '<div class="grid-2"><section class="panel t3"><div class="panel-h"><h2>Fan service fee</h2></div><p class="small muted">Added at checkout and shown before the fan pays. It\u2019s ours: the venue\u2019s share is on face value only.</p><div class="scx-form scx-2">' +
        '<label class="field"><span class="lbl">Percent of the ticket</span><input class="input" id="scx-f-pct" inputmode="decimal" value="' + d.fanFeeBps / 100 + '"></label>' +
        '<label class="field"><span class="lbl">Plus per ticket</span><input class="input" id="scx-f-flat" inputmode="decimal" value="' + d.fanFeeCents / 100 + '"></label></div>' +
        (ex ? '<p class="small">A ' + esc(usd(ex.unitCents, true)) + ' ' + esc(ex.tier) + ' ticket costs the fan <b class="num">' + usd(ex.totalCents, true) + '</b> (' + usd(ex.feeEachCents, true) + ' fee).</p>' : '') +
        '<button class="btn primary" data-scx-o="savefee">Save the fee</button></section>' + dealPanel(d, ev) + '</div>' +
      '<section class="panel t3"><div class="panel-h"><h2>Tiers</h2></div><div class="table-wrap"><table class="crm"><thead><tr><th>Tier</th><th class="r">Price</th><th class="r h">Fee</th><th class="r">Sold</th><th class="r h">Left</th><th class="h">Sales</th></tr></thead><tbody>' +
        t.tiers.map(function (x) { return '<tr><td><b>' + esc(x.name) + '</b></td><td class="r num">' + usd(x.priceCents) + '</td><td class="r num h">' + usd(x.feeEachCents, true) + '</td><td class="r num">' + x.sold + '</td><td class="r num h">' + (x.capacity - x.sold) + '</td><td class="h">' + (x.salesOpen && !cancelled ? chip('Open', 'good') : chip('Closed', 'plain')) + '</td></tr>'; }).join('') +
        '</tbody></table></div></section>' +
      (cancelled ? '' : '<div class="grid-2"><section class="panel t3"><div class="panel-h"><h2>Box office</h2><span class="small muted">Walk-up sale at the door</span></div><div class="scx-form scx-2">' +
        '<label class="field"><span class="lbl">Tier</span><select class="input" id="scx-b-tier">' + tierOpts + '</select></label>' +
        '<label class="field"><span class="lbl">How many</span><input class="input" id="scx-b-qty" inputmode="numeric" value="1"></label>' +
        '<label class="field"><span class="lbl">Paid with</span><select class="input" id="scx-b-method"><option value="cash">Cash</option><option value="card">Card at the door</option></select></label>' +
        '<label class="field"><span class="lbl">Name</span><input class="input" id="scx-b-name" placeholder="Optional"></label>' +
        '<label class="field"><span class="lbl">Phone</span><input class="input" id="scx-b-phone" type="tel" placeholder="For the CRM"></label>' +
        '<label class="field"><span class="lbl">Email</span><input class="input" id="scx-b-email" type="email" placeholder="For the CRM"></label></div>' +
        '<label class="scx-check"><input type="checkbox" id="scx-b-sms"> They said yes to show texts</label><label class="scx-check"><input type="checkbox" id="scx-b-admit" checked> Let them in now (counts at the door)</label>' +
        '<button class="btn primary" data-scx-o="boxsale">Record the sale</button></section>' +
        '<section class="panel t3"><div class="panel-h"><h2>Comp a ticket</h2><span class="small muted">Free, straight into their app</span></div><div class="scx-form">' +
        '<label class="field"><span class="lbl">To</span><input class="input" id="scx-c-to" placeholder="@handle or email"></label>' +
        '<div class="scx-2"><label class="field"><span class="lbl">Tier</span><select class="input" id="scx-c-tier">' + tierOpts + '</select></label>' +
        '<label class="field"><span class="lbl">How many</span><input class="input" id="scx-c-qty" inputmode="numeric" value="1"></label></div>' +
        '<label class="field"><span class="lbl">Note</span><input class="input" id="scx-c-note" placeholder="Artist guest, press, giveaway"></label>' +
        '<button class="btn primary" data-scx-o="comp">Send the comp</button></div></section></div>') +
      '<section class="panel t3"><div class="panel-h"><h2>Orders</h2><span class="small muted">' + plural(t.orders.length, 'order') + '</span></div>' +
        (t.orders.length ? '<div class="table-wrap"><table class="crm"><thead><tr><th>Buyer</th><th class="h">Tier</th><th class="r">Total</th><th class="r h">Fee</th><th>Status</th><th class="h">When</th><th></th></tr></thead><tbody>' +
          t.orders.map(function (o) {
            var st = o.status === 'paid' ? chip(o.source === 'box_office' ? 'Box office' : o.source === 'comp' ? 'Comp' : 'Paid', 'good') : o.status === 'refunded' ? chip('Refunded ' + usd(o.refundedCents, true), 'warn') : chip(o.status === 'pending' ? 'Checkout open' : 'Failed', 'plain');
            return '<tr><td><b>' + esc(o.buyer || 'Walk-up') + '</b><span class="sub">' + esc([o.email, o.phone].filter(Boolean).join(', ') || 'No contact details') + '</span></td><td class="h">' + esc((o.qty || o.tickets) + ' \u00d7 ' + (o.tier || '')) + '</td>' +
              '<td class="r num">' + usd(o.totalCents, true) + '</td><td class="r num h">' + usd(o.feeCents, true) + '</td><td>' + st + '</td><td class="h small">' + esc(stamp(o.createdAt)) + '</td>' +
              '<td class="r">' + (o.status === 'paid' ? '<button class="btn ghost sm" data-scx-o="refund" data-v="' + esc(o.id) + '">Refund</button>' + (o.feeCents ? ' <button class="btn ghost sm" data-scx-o="refund-face" data-v="' + esc(o.id) + '" title="Refund the ticket price, keep the service fee">Refund, keep fee</button>' : '') : '') + '</td></tr>';
          }).join('') + '</tbody></table></div>' : '<p class="muted">No orders yet. They show here the moment someone buys.</p>') + '</section>' +
      (cancelled ? '' : '<section class="panel t3 scx-danger"><div class="panel-h"><h2>Cancel this show</h2></div><p class="small">Refunds every paid order in full (fee included) through Stripe, voids every ticket so nothing scans, takes the show off sale, and tells every ticket holder.</p>' +
        '<label class="field"><span class="lbl">Reason fans will see</span><input class="input" id="scx-cancel-why" placeholder="Venue flooded, artist illness\u2026"></label>' +
        '<button class="btn ghost scx-bad-btn" data-scx-o="cancel">Cancel and refund ' + plural(paid.filter(function (o) { return o.totalCents > 0; }).length, 'order') + '</button></section>');
  }

  // ---------- Reconcile ----------
  function pageRecon(r) {
    r.innerHTML = head('Reconcile', 'After every show, Subcurrent checks tickets against sales, Stripe against orders, the door against scans, and the books against what a show needs. Safe fixes run on their own.') + '<div data-scx-body><p class="muted">Checking shows\u2026</p></div>';
    oapi('/owner/reconcile').then(function (l) {
      if (OP.page !== 'recon') return;
      OP.data.recon = l;
      var cur = l.shows.filter(function (s) { return s.slug === OP.show; })[0] || l.shows.filter(function (s) { return new Date(s.startAt) < Date.now(); })[0] || l.shows[0];
      if (!cur) { r.querySelector('[data-scx-body]').innerHTML = '<section class="panel t3"><p>No published shows yet.</p></section>'; return; }
      OP.show = cur.slug; save('op_show', OP.show);
      return oapi('/owner/reconcile/' + encodeURIComponent(cur.slug)).then(function (d) { if (OP.page === 'recon') paintRecon(r, l, d); });
    }).catch(function (e) { fail(r, e); });
  }
  function reconChip(s) {
    if (s.signedOff) return chip('Signed off', 'good');
    if (!s.last) return chip(new Date(s.startAt) > Date.now() ? 'Upcoming' : 'Not checked', 'plain');
    if (s.last.status === 'balanced') return chip('Balanced', 'good');
    return chip((s.last.errors ? plural(s.last.errors, 'problem') : plural(s.last.warnings, 'warning')), s.last.errors ? 'bad' : 'warn');
  }
  var SEV = { error: ['Problem', 'bad'], warn: ['Check', 'warn'], info: ['Note', 'plain'] };
  function paintRecon(r, l, d) {
    var t = d.totals, ev = d.event;
    var list = '<section class="panel t3 scx-recon-list"><div class="panel-h"><h2>Shows</h2>' + (l.auto && l.auto.ran && l.auto.ran.length ? '<span class="small muted">Re-checked ' + plural(l.auto.ran.length, 'show') + ' just now</span>' : '') + '</div><ul class="scx-list">' +
      l.shows.map(function (s) {
        return '<li><button class="scx-li' + (s.slug === ev.slug ? ' on' : '') + '" data-scx-o="recon-pick" data-v="' + esc(s.slug) + '"><span><b>' + esc(s.title) + '</b><span class="sub">' + esc(day(s.startAt)) + (s.last ? ', net ' + usd(s.last.net) : '') + '</span></span>' + (s.slug === ev.slug && !s.signedOff ? (d.status === 'balanced' ? chip('Balanced', 'good') : chip(plural(d.issues.filter(function (i) { return i.severity !== 'info'; }).length, 'item'), d.issues.some(function (i) { return i.severity === 'error'; }) ? 'bad' : 'warn')) : reconChip(s)) + '</button></li>';
      }).join('') + '</ul></section>';
    var issues = d.issues.length ? d.issues.map(function (i, n) {
      var sev = SEV[i.severity] || SEV.info;
      var fix = i.fix ? (i.fix.action === 'open_deal' ? '<button class="btn ghost sm" data-scx-o="go-tix">' + esc(i.fix.label) + '</button>' : '<button class="btn ' + (i.fix.safe ? 'primary' : 'ghost') + ' sm" data-scx-o="fix" data-v="' + n + '">' + esc(i.fix.label) + '</button>') : '';
      return '<li class="scx-issue scx-sev-' + i.severity + '"><span class="chip scx-' + sev[1] + '">' + sev[0] + '</span><div><b>' + esc(i.title) + '</b><p class="small muted">' + esc(i.detail) + '</p></div>' + fix + '</li>';
    }).join('') : '<li class="scx-issue"><span class="chip scx-good">Balanced</span><div><b>Every number agrees.</b><p class="small muted">Tickets, orders, Stripe, the door and the books all line up.</p></div></li>';
    var row = function (l2, v, cls) { return '<div class="kv"><span>' + l2 + '</span><span class="num ' + (cls || '') + '">' + v + '</span></div>'; };
    r.querySelector('[data-scx-body]').innerHTML = '<div class="scx-recon">' + list + '<div class="scx-col">' +
      '<section class="panel t3"><div class="panel-h"><h2>' + esc(ev.title) + '</h2>' + (ev.reconciledAt ? chip('Signed off ' + day(ev.reconciledAt), 'good') : d.status === 'balanced' ? chip('Balanced', 'good') : chip('Needs review', 'warn')) + '</div>' +
        '<p class="small muted">' + esc(day(ev.startAt)) + '. Checked ' + esc(ago(d.checkedAt)) + (d.stripe.live ? ', ' + plural(d.stripe.checked, 'payment') + ' confirmed with Stripe' : ', Stripe in test mode') + '.</p>' +
        '<ul class="scx-issues">' + issues + '</ul>' +
        '<div class="row scx-actions"><button class="btn primary sm" data-scx-o="recon-run">Check again and apply safe fixes</button><button class="btn ghost sm" data-scx-o="recon-csv">Settlement sheet (CSV)</button>' +
        (ev.reconciledAt ? '<button class="btn ghost sm" data-scx-o="recon-reopen">Reopen</button>' : '') + '</div>' +
        (ev.reconciledAt ? '<p class="small muted">Signed off by ' + esc(ev.reconciledBy) + '.</p>' : '<div class="scx-signoff"><input class="input" id="scx-r-note" placeholder="Note (needed if a problem is still open)"><button class="btn ghost sm" data-scx-o="recon-sign">Sign off the show</button></div>') + '</section>' +
      '<div class="grid-2"><section class="panel t3"><div class="panel-h"><h2>Settlement</h2></div>' +
        row('Ticket sales (face)', usd(t.face, true)) + row('Service fees', usd(t.fees, true)) + row('<b>Gross</b>', '<b>' + usd(t.gross, true) + '</b>') +
        row('Refunded', usd(-t.refunded, true)) + row('Card processing', usd(-t.processing, true)) + row('Venue fee', usd(-t.venue, true)) + row('Costs', usd(-t.expenses, true)) + row('Crew labor (' + t.laborHours + ' h)', usd(-t.labor, true)) +
        row('<b>Net</b>', '<b>' + usd(t.net, true) + '</b>', t.net < 0 ? 'scx-t-bad' : '') + '</section>' +
      '<section class="panel t3"><div class="panel-h"><h2>Venue and cash</h2></div>' +
        row('Venue owed', usd(t.venueSettlement.owed, true)) + row('Cash taken at the door', usd(t.venueSettlement.cashHeldAtDoor, true)) + row('<b>' + (t.venueSettlement.due >= 0 ? 'We pay the venue' : 'The venue pays us') + '</b>', '<b>' + usd(Math.abs(t.venueSettlement.due), true) + '</b>') +
        row('Card money in (after refunds and fees)', usd(t.stripeNet, true)) +
        '<div class="panel-h" style="margin-top:12px"><h2>Door</h2></div>' + row('Tickets live', t.ticketsIssued) + row('Checked in', t.checkedIn + (t.showRate != null ? ' (' + t.showRate + '%)' : '')) + row('Walk-ups', t.walkups) + row('No-shows', t.noShows) + row('Voided', t.ticketsVoided) + '</section></div>' +
      (d.history && d.history.length ? '<section class="panel t3"><div class="panel-h"><h2>Runs</h2></div><ul class="scx-hist">' + d.history.map(function (h) {
        return '<li><span class="small">' + esc(stamp(h.at)) + '</span><span>' + esc(h.by) + (h.auto ? ' (automatic)' : '') + '</span><span>' + (h.status === 'balanced' ? chip('Balanced', 'good') : chip(plural(h.issues, 'item'), 'warn')) + '</span><span class="small muted">' + esc(h.fixed.filter(function (f) { return f.done; }).map(function (f) { return f.done; }).join('; ')) + '</span></li>';
      }).join('') + '</ul></section>' : '') + '</div></div>';
    OP.data.reconShow = d;
  }

  // ---------- CRM ----------
  var SEG_LABEL = [['all', 'Everyone'], ['customers', 'Buyers'], ['regulars', 'Regulars'], ['vip', 'VIPs'], ['lapsed', 'Lapsed'], ['leads', 'No purchase yet'], ['sms', 'Text opt-in'], ['email', 'Email opt-in'], ['walkups', 'Box office'], ['imported', 'Imported'], ['no_phone', 'No phone'], ['tasks', 'Open tasks']];
  var STAGE = { lead: ['Lead', 'plain'], customer: ['Customer', 'good'], regular: ['Regular', 'good'], vip: ['VIP', 'vip'], lapsed: ['Lapsed', 'warn'] };
  function crmQuery() {
    var q = OP.crm, p = ['segment=' + encodeURIComponent(q.segment), 'sort=' + encodeURIComponent(q.sort)];
    if (q.q) p.push('q=' + encodeURIComponent(q.q));
    if (q.tag) p.push('tag=' + encodeURIComponent(q.tag));
    return p.join('&');
  }
  function pageCrm(r, keepTable) {
    if (!keepTable || !r.querySelector('[data-scx-crm]')) {
      r.innerHTML = head('CRM', 'Every fan who bought, signed up, walked up or was imported, filled in on its own from ticketing and the app. Phone and email first.',
        '<button class="btn ghost" data-scx-o="crm-add">Add a contact</button><label class="btn ghost scx-file">Import CSV<input type="file" accept=".csv,text/csv" id="scx-crm-file" hidden></label><button class="btn ghost" data-scx-o="crm-csv">Export CSV</button><button class="btn primary" data-scx-o="crm-msg">Message these</button>') +
        '<div data-scx-crm><p class="muted">Loading contacts\u2026</p></div>';
    }
    return Promise.all([oapi('/owner/crm/contacts?' + crmQuery() + (OP.data.crmSynced ? '' : '&sync=1')), oapi('/owner/crm/tasks')]).then(function (d) {
      OP.data.crmSynced = true;
      OP.data.crm = d[0];
      OP.data.tasks = d[1];
      if (OP.page === 'crm') paintCrm(r);
    }).catch(function (e) { fail(r, e); });
  }
  function pct(n, of) { return of ? Math.round((n / of) * 100) + '%' : '0%'; }
  function paintCrm(r) {
    var d = OP.data.crm, s = d.stats, q = OP.crm;
    var tags = Object.keys(d.tags).sort();
    var box = r.querySelector('[data-scx-crm]');
    var focused = document.activeElement && document.activeElement.id === 'scx-crm-q';
    box.innerHTML =
      '<div class="kpis">' + kpi('Contacts', d.total.toLocaleString(), s.newThisMonth + ' new in 30 days') + kpi('With a phone', pct(s.withPhone, d.total), s.withPhone + ' numbers', s.withPhone < d.total / 2 ? 'warn' : '') +
        kpi('With an email', pct(s.withEmail, d.total), s.withEmail + ' addresses') + kpi('Text opt-ins', String(s.smsOptIn), d.channels.sms ? 'Texts send for real' : 'Texts simulated (no Twilio)') +
        kpi('Repeat buyers', s.repeatRate + '%', 'Of everyone who bought') + kpi('Avg spend', usd(s.avgSpendCents), 'Per buyer') + '</div>' +
      '<div class="segs" role="group" aria-label="Segments">' + SEG_LABEL.map(function (g) { return '<button data-scx-o="crm-seg" data-v="' + g[0] + '" aria-pressed="' + (q.segment === g[0]) + '">' + esc(g[1]) + ' <span class="num">' + (d.segments[g[0]] || 0) + '</span></button>'; }).join('') + '</div>' +
      '<div class="builder scx-crm-bar"><input class="input" id="scx-crm-q" type="search" placeholder="Search name, email, phone, artist, tag" value="' + esc(q.q) + '" aria-label="Search contacts">' +
        '<label>Sort <select class="input" id="scx-crm-sort">' + [['recent', 'Last seen'], ['score', 'Engagement score'], ['spend', 'Spend'], ['shows', 'Shows attended'], ['new', 'Newest'], ['name', 'Name']].map(function (o) { return '<option value="' + o[0] + '"' + (q.sort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></label>' +
        (tags.length ? '<label>Tag <select class="input" id="scx-crm-tag"><option value="">Any</option>' + tags.map(function (t) { return '<option' + (q.tag === t ? ' selected' : '') + '>' + esc(t) + '</option>'; }).join('') + '</select></label>' : '') +
        '<span class="count"><b class="num">' + d.matched + '</b> ' + (d.matched === 1 ? 'contact' : 'contacts') + '</span><button class="btn ghost sm" data-scx-o="crm-sync">Sync now</button></div>' +
      (OP.data.tasks.length ? '<section class="panel t3 scx-tasks"><div class="panel-h"><h2>Open tasks</h2><span class="small muted">' + OP.data.tasks.length + '</span></div><ul class="scx-list">' + OP.data.tasks.slice(0, 6).map(function (t) {
        var late = t.dueAt && new Date(t.dueAt) < Date.now();
        return '<li class="scx-task"><button class="btn ghost sm" data-scx-o="task-done" data-v="' + esc(t.id) + '">Done</button><span><b>' + esc(t.text) + '</b><span class="sub">' + esc(t.contact.name || '') + (t.dueAt ? ', due ' + esc(day(t.dueAt)) : '') + '</span></span>' + (late ? chip('Overdue', 'bad') : '') + '<button class="btn ghost sm" data-scx-o="crm-open" data-v="' + esc(t.contact.id) + '">Open</button></li>';
      }).join('') + '</ul></section>' : '') +
      (d.contacts.length ? '<div class="table-wrap"><table class="crm"><thead><tr><th>Contact</th><th>Stage</th><th class="r h">Score</th><th class="r h">Shows</th><th class="r">Spend</th><th>Last seen</th><th class="h">Source</th><th class="h">Reach</th></tr></thead><tbody>' +
        d.contacts.map(function (c) {
          var st = STAGE[c.stage] || STAGE.lead;
          var reach = [c.phone ? (c.smsOptIn ? 'Text' : 'Phone') : '', c.email ? (c.emailOptIn ? 'Email' : 'Email, no opt-in') : '', c.fanId ? 'App' : ''].filter(Boolean).join(', ') || 'None';
          return '<tr data-scx-o="crm-open" data-v="' + esc(c.id) + '" tabindex="0"' + (c.status === 'do_not_contact' ? ' class="scx-dnc"' : '') + '><td><b>' + esc(c.name) + '</b><span class="sub">' + esc([c.email, c.phone].filter(Boolean).join(', ') || 'No contact details') + '</span>' + (c.tags.length ? '<span class="scx-tags">' + c.tags.slice(0, 3).map(function (t) { return '<i>' + esc(t) + '</i>'; }).join('') + '</span>' : '') + '</td>' +
            '<td>' + chip(st[0], st[1]) + (c.openTasks ? ' ' + chip(c.openTasks + ' task' + (c.openTasks > 1 ? 's' : ''), 'warn') : '') + '</td><td class="r num h">' + c.rfm.score + '</td><td class="r num h">' + c.showsAttended + '</td><td class="r num">' + usd(c.spendCents) + '</td><td class="small">' + esc(ago(c.lastSeenAt)) + '</td>' +
            '<td class="h">' + chip({ app: 'App', checkout: 'Checkout', box_office: 'Box office', import: 'Import', manual: 'Added' }[c.source] || c.source, 'plain') + '</td><td class="h small">' + esc(reach) + '</td></tr>';
        }).join('') + '</tbody></table></div>' + (d.matched > d.contacts.length ? '<p class="small muted">Showing the first ' + d.contacts.length + '. Search or pick a segment to narrow it down.</p>' : '')
        : '<section class="panel t3"><p>' + (d.total ? 'Nobody matches. Try another segment or clear the search.' : 'No contacts yet. They appear here when fans sign up or buy, or when you import a partner list.') + '</p></section>');
    if (focused) { var qi = $('#scx-crm-q'); if (qi) { qi.focus(); qi.setSelectionRange(qi.value.length, qi.value.length); } }
    var f = $('#scx-crm-file');
    if (f) f.onchange = function () { importCsv(f.files[0]); f.value = ''; };
  }

  // The owner portal's own drawer (separate from the generated app's, which re-renders on its own).
  function drawer(html) {
    var w = $('#scx-dw');
    if (!w) {
      var host = $('#ownerView') || document.body;
      host.insertAdjacentHTML('beforeend', '<div class="drawer-wrap scx-dw" id="scx-dw"><div class="sheet-backdrop" data-scx-o="dw-close"></div><aside class="drawer" role="dialog" aria-modal="true" aria-label="Details"></aside></div>');
      w = $('#scx-dw');
    }
    $('.drawer', w).innerHTML = '<button class="icon-btn scx-dw-x" data-scx-o="dw-close" aria-label="Close">\u00d7</button>' + html;
    w.classList.add('on');
    $('.drawer', w).scrollTop = 0;
  }
  function closeDrawer() { var w = $('#scx-dw'); if (w) w.classList.remove('on'); OP.contact = null; }

  function openContact(id) {
    OP.contact = id;
    drawer('<p class="muted">Loading\u2026</p>');
    oapi('/owner/crm/contacts/' + encodeURIComponent(id)).then(function (d) { if (OP.contact === id) paintContact(d); }).catch(function (e) { drawer('<p class="scx-t-bad">' + esc(e.message) + '</p>'); });
  }
  var KIND = { note: 'Note', task: 'Task', call: 'Call', sms: 'Text', email: 'Email', push: 'Push', purchase: 'Purchase', refund: 'Refund', checkin: 'Check-in', signup: 'Joined', import: 'Import' };
  function paintContact(d) {
    var c = d.contact, st = STAGE[c.stage] || STAGE.lead, ch = OP.data.crm ? OP.data.crm.channels : {};
    drawer('<div class="scx-ct"><div class="scx-ct-h"><span class="av" aria-hidden="true">' + esc((c.name || '?').split(/\s+/).map(function (w) { return w[0]; }).join('').slice(0, 2).toUpperCase()) + '</span><div><h2>' + esc(c.name) + '</h2><p class="small muted">' +
        chip(st[0], st[1]) + ' Score ' + c.rfm.score + ' (recency ' + c.rfm.r + ', frequency ' + c.rfm.f + ', spend ' + c.rfm.m + ' of 5)</p></div></div>' +
      '<div class="pf-stats scx-ct-stats"><div><b class="num">' + c.showsAttended + '</b><span>Shows</span></div><div><b class="num">' + c.ticketsCount + '</b><span>Tickets</span></div><div><b class="num">' + usd(c.spendCents) + '</b><span>Spend</span></div><div><b class="num">' + c.ordersCount + '</b><span>Orders</span></div></div>' +
      '<p class="small muted">' + esc(['First seen ' + day(c.firstSeenAt), c.lastSeenAt ? 'last seen ' + ago(c.lastSeenAt).toLowerCase() : null, c.favoriteArtist ? 'favorite artist ' + c.favoriteArtist : null, d.app && d.app.handle ? 'app @' + d.app.handle : c.fanId ? 'has the app' : 'not on the app'].filter(Boolean).join(', ')) + '.</p>' +
      (d.app ? '<p class="small muted">In the app: ' + esc([plural(d.app.posts, 'post'), plural(d.app.comments, 'comment'), plural(d.app.trackIds, 'Track ID ask'), plural(d.app.questions, 'artist question'), 'going to ' + d.app.going].join(', ')) + '.</p>' : '') +
      '<h3>Details</h3><div class="scx-form scx-2">' +
        '<label class="field"><span class="lbl">Name</span><input class="input" id="scx-ct-name" value="' + esc(c.name === (c.email || c.phone) ? '' : c.name) + '"></label>' +
        '<label class="field"><span class="lbl">Phone</span><input class="input" id="scx-ct-phone" type="tel" value="' + esc(c.phone || '') + '"></label>' +
        '<label class="field"><span class="lbl">Email</span><input class="input" id="scx-ct-email" type="email" value="' + esc(c.email || '') + '"></label>' +
        '<label class="field"><span class="lbl">Owner on the team</span><input class="input" id="scx-ct-owner" value="' + esc(c.assignedTo || '') + '" placeholder="Who looks after them"></label></div>' +
      '<label class="field"><span class="lbl">Tags</span><input class="input" id="scx-ct-tags" value="' + esc(c.tags.join(', ')) + '" placeholder="street team, VIP table, bass"></label>' +
      '<label class="scx-check"><input type="checkbox" id="scx-ct-sms"' + (c.smsOptIn ? ' checked' : '') + '> OK to text</label><label class="scx-check"><input type="checkbox" id="scx-ct-em"' + (c.emailOptIn ? ' checked' : '') + '> OK to email</label>' +
      '<label class="scx-check"><input type="checkbox" id="scx-ct-dnc"' + (c.status === 'do_not_contact' ? ' checked' : '') + '> Do not contact</label>' +
      '<button class="btn primary sm" data-scx-o="ct-save" data-v="' + esc(c.id) + '">Save</button>' +
      '<h3>Message</h3><div class="scx-form"><div class="seg" role="group" aria-label="Channel">' +
        [['sms', 'Text', c.smsOptIn && c.phone, ch.sms], ['email', 'Email', c.emailOptIn && c.email, ch.email], ['push', 'Push', c.fanId, ch.push]].map(function (x, i) {
          return '<button data-scx-o="ct-ch" data-v="' + x[0] + '" aria-pressed="' + (i === 0 ? 'true' : 'false') + '"' + (x[2] ? '' : ' disabled title="They haven\u2019t opted in, or there\u2019s no ' + (x[0] === 'push' ? 'app account' : x[0] === 'sms' ? 'phone' : 'email') + '"') + '>' + x[1] + (x[3] ? '' : ' (sim)') + '</button>';
        }).join('') + '</div><textarea class="input" id="scx-ct-msg" rows="3" placeholder="Write to ' + esc(c.name) + '"></textarea><button class="btn ghost sm" data-scx-o="ct-send" data-v="' + esc(c.id) + '">Send</button></div>' +
      '<h3>Log</h3><div class="scx-form"><textarea class="input" id="scx-ct-note" rows="2" placeholder="Note, call summary or task"></textarea><div class="row"><select class="input" id="scx-ct-kind"><option value="note">Note</option><option value="call">Call</option><option value="task">Task</option></select><input class="input" id="scx-ct-due" type="date" aria-label="Task due date"><button class="btn ghost sm" data-scx-o="ct-log" data-v="' + esc(c.id) + '">Add</button></div></div>' +
      (d.tasks.filter(function (t) { return !t.doneAt; }).length ? '<h3>Open tasks</h3><ul class="scx-list">' + d.tasks.filter(function (t) { return !t.doneAt; }).map(function (t) { return '<li class="scx-task"><button class="btn ghost sm" data-scx-o="task-done" data-v="' + esc(t.id) + '">Done</button><span>' + esc(t.text) + (t.dueAt ? '<span class="sub">Due ' + esc(day(t.dueAt)) + '</span>' : '') + '</span></li>'; }).join('') + '</ul>' : '') +
      (d.shows.length ? '<h3>Shows</h3><ul class="scx-list">' + d.shows.map(function (s) { return '<li class="scx-row"><span><b>' + esc(s.title) + '</b><span class="sub">' + esc(day(s.startAt) + ', ' + s.tier) + '</span></span>' + (s.voided ? chip('Refunded', 'warn') : s.checkedIn ? chip('Came', 'good') : chip(new Date(s.startAt) > Date.now() ? 'Going' : 'No-show', 'plain')) + '</li>'; }).join('') + '</ul>' : '') +
      '<h3>Timeline</h3><ul class="scx-tl">' + d.timeline.map(function (t) { return '<li><span class="chip scx-plain">' + esc(KIND[t.kind] || t.kind) + '</span><div><span>' + esc(t.text) + '</span><span class="sub">' + esc(stamp(t.at) + (t.by ? ', ' + t.by : '')) + '</span></div></li>'; }).join('') + '</ul></div>');
    OP.ctChannel = 'sms';
    var first = $$('#scx-dw [data-scx-o="ct-ch"]').filter(function (b) { return !b.disabled; })[0];
    if (first) { OP.ctChannel = first.getAttribute('data-v'); $$('#scx-dw [data-scx-o="ct-ch"]').forEach(function (b) { b.setAttribute('aria-pressed', String(b === first)); }); }
  }
  function composer() {
    var d = OP.data.crm, ch = d.channels;
    drawer('<h2>Message ' + esc((SEG_LABEL.filter(function (g) { return g[0] === OP.crm.segment; })[0] || ['', 'these'])[1].toLowerCase()) + (OP.crm.q ? ' matching \u201c' + esc(OP.crm.q) + '\u201d' : '') + '</h2>' +
      '<p class="small muted">Goes only to people who can get it: texts to opted-in phones, email to opted-in addresses, push to app accounts. Do-not-contact is skipped. Texts end with \u201cReply STOP to opt out.\u201d</p>' +
      '<div class="seg" role="group" aria-label="Channel">' + [['sms', 'Text', ch.sms], ['email', 'Email', ch.email], ['push', 'Push', ch.push]].map(function (x, i) { return '<button data-scx-o="cm-ch" data-v="' + x[0] + '" aria-pressed="' + (i === 0) + '">' + x[1] + (x[2] ? '' : ' (simulated)') + '</button>'; }).join('') + '</div>' +
      '<input class="input" id="scx-cm-subj" placeholder="Email subject" hidden>' +
      '<textarea class="input" id="scx-cm-text" rows="5" placeholder="Doors at 9. Location drops at 7 to ticket holders."></textarea>' +
      '<p class="small" id="scx-cm-reach">Working out who this reaches\u2026</p><button class="btn primary" data-scx-o="cm-send">Send</button>');
    OP.cmChannel = 'sms';
    reachPreview();
  }
  function reachPreview() {
    var q = OP.crm;
    oapi('/owner/crm/send', { method: 'POST', body: { channel: OP.cmChannel, text: 'x', segment: q.segment, q: q.q || undefined, tag: q.tag || undefined, dryRun: true } }).then(function (r) {
      var el = $('#scx-cm-reach');
      if (el) el.innerHTML = 'Reaches <b class="num">' + r.reachable + '</b> of ' + r.picked + (r.live ? '.' : '. This channel isn\u2019t connected yet, so sends are simulated and logged.');
    }).catch(function () {});
  }
  function importCsv(file) {
    if (!file) return;
    var fr = new FileReader();
    fr.onload = function () {
      var rows = parseCsv(String(fr.result || ''));
      if (rows.length < 2) return toast('That file has no rows under the header.', true);
      var h = rows[0].map(function (x) { return x.trim().toLowerCase(); });
      var col = function (re) { for (var i = 0; i < h.length; i++) if (re.test(h[i])) return i; return -1; };
      var iName = col(/^(full ?name|name|customer|attendee|buyer)/), iFirst = col(/^first/), iLast = col(/^last/), iEmail = col(/e-?mail/), iPhone = col(/phone|mobile|cell/), iSms = col(/sms|text/), iEm = col(/(marketing|email).*(opt|consent)|opt.?in/), iTags = col(/^tags?$/);
      if (iEmail < 0 && iPhone < 0) return toast('No email or phone column found. Name a column \u201cEmail\u201d or \u201cPhone\u201d.', true);
      var yes = function (v) { return /^(y|yes|true|1|opted ?in|subscribed)$/i.test(String(v || '').trim()); };
      var out = rows.slice(1).map(function (r) {
        var name = iName >= 0 ? r[iName] : [iFirst >= 0 ? r[iFirst] : '', iLast >= 0 ? r[iLast] : ''].join(' ');
        return { name: (name || '').trim() || undefined, email: iEmail >= 0 ? (r[iEmail] || '').trim() || undefined : undefined, phone: iPhone >= 0 ? (r[iPhone] || '').trim() || undefined : undefined, smsOptIn: iSms >= 0 ? yes(r[iSms]) : undefined, emailOptIn: iEm >= 0 ? yes(r[iEm]) : undefined, tags: iTags >= 0 && r[iTags] ? r[iTags].split(/[;|]/).map(function (t) { return t.trim().slice(0, 30); }).filter(Boolean).slice(0, 10) : undefined };
      }).slice(0, 5000);
      var src = file.name.replace(/\.csv$/i, '').slice(0, 60) || 'Import';
      toast('Importing ' + out.length + ' rows\u2026');
      oapi('/owner/crm/import', { method: 'POST', body: { source: src, rows: out } }).then(function (r) {
        toast('Imported: ' + r.added + ' new, ' + r.updated + ' updated' + (r.skipped ? ', ' + r.skipped + ' skipped (no email or phone)' : '') + '.');
        var root2 = root(); if (root2) pageCrm(root2, true);
      }).catch(function (e) { toast(e.message, true); });
    };
    fr.readAsText(file);
  }

  // ---------- Artists ----------
  function pageArtists(r) {
    r.innerHTML = head('Artists', 'Give artists a sign-in code so they can answer Track IDs and fan questions and post to the crowd themselves. Answer for them here when they can\u2019t.') + '<div data-scx-body><p class="muted">Loading\u2026</p></div>';
    Promise.all([oapi('/owner/artists'), oapi('/owner/artists/inbox/all')]).then(function (d) { if (OP.page === 'artists') { OP.data.artists = d[0]; OP.data.inbox = d[1]; paintArtists(r); } }).catch(function (e) { fail(r, e); });
  }
  function paintArtists(r) {
    var list = OP.data.artists, inbox = OP.data.inbox;
    var openQ = inbox.questions.filter(function (q) { return !q.hidden; });
    var pending = inbox.shows.reduce(function (n, s) { return n + s.moments.filter(function (m) { return !m.answer && m.asks; }).length; }, 0);
    r.querySelector('[data-scx-body]').innerHTML =
      '<div class="kpis">' + kpi('Artists', String(list.length), plural(list.filter(function (a) { return a.hasCode; }).length, 'can sign in', 'can sign in')) + kpi('Track IDs waiting', String(pending), 'Moments fans asked about', pending ? 'warn' : '') + kpi('Questions waiting', String(openQ.length), 'Across every artist', openQ.length ? 'warn' : '') + kpi('Followers', String(list.reduce(function (n, a) { return n + a.followers; }, 0)), 'Fans following artists') + '</div>' +
      '<section class="panel t3"><div class="panel-h"><h2>Track ID</h2><span class="small muted">Taps a few minutes apart are one track. The answer goes to everyone who asked.</span></div>' +
        (inbox.shows.filter(function (s) { return s.moments.length; }).length ? inbox.shows.filter(function (s) { return s.moments.length; }).map(function (s) {
          return '<h3>' + esc(s.title) + ' <span class="small muted">' + esc(day(s.startAt)) + '</span></h3><ul class="scx-moments">' + s.moments.map(function (m) { return momentRow(m, s.slug, 'owner'); }).join('') + '</ul>';
        }).join('') : '<p class="muted">No Track ID asks yet. During a set, fans tap \u201cWhat\u2019s this track?\u201d on the show page.</p>') + '</section>' +
      '<section class="panel t3"><div class="panel-h"><h2>Questions for artists</h2><span class="small muted">Most upvoted first</span></div>' +
        (openQ.length ? '<ul class="scx-list">' + openQ.map(function (q) {
          return '<li class="scx-q"><div><b>' + esc(q.text) + '</b><span class="sub">' + esc(q.by + ' to ' + (q.artist || 'an artist') + ', ' + ago(q.at).toLowerCase() + ', ' + plural(q.votes, 'upvote')) + '</span></div>' +
            '<div class="scx-q-a"><input class="input" id="scx-qa-' + esc(q.id) + '" placeholder="Answer as Subcurrent"><button class="btn ghost sm" data-scx-o="q-answer" data-v="' + esc(q.id) + '">Answer</button><button class="btn ghost sm" data-scx-o="q-hide" data-v="' + esc(q.id) + '">Hide</button></div></li>';
        }).join('') + '</ul>' : '<p class="muted">No open questions.</p>') + '</section>' +
      '<section class="panel t3"><div class="panel-h"><h2>Artists</h2></div><div class="table-wrap"><table class="crm"><thead><tr><th>Artist</th><th class="h">Shows</th><th class="r">Followers</th><th class="r h">Questions</th><th class="r h">Track IDs</th><th>Sign-in</th></tr></thead><tbody>' +
        list.map(function (a) {
          return '<tr><td><b>' + esc(a.name) + '</b>' + (a.verified ? ' ' + chip('Verified', 'good') : '') + '<span class="sub">' + esc(a.genre || '') + '</span></td><td class="h small">' + esc(a.shows.slice(0, 2).map(function (s) { return s.title; }).join(', ')) + '</td>' +
            '<td class="r num">' + a.followers + '</td><td class="r num h">' + a.openQuestions + '</td><td class="r num h">' + a.pendingTrackIds + '</td>' +
            '<td><button class="btn ghost sm" data-scx-o="a-code" data-v="' + esc(a.id) + '">' + (a.hasCode ? 'New code' : 'Issue code') + '</button></td></tr>';
        }).join('') + '</tbody></table></div><div id="scx-a-code"></div></section>' +
      '<section class="panel t3"><div class="panel-h"><h2>Set times</h2><span class="small muted">Track ID uses them to know who was playing</span></div>' +
        inbox.shows.filter(function (s) { return s.lineup.length > 1; }).slice(0, 6).map(function (s) {
          return '<h3>' + esc(s.title) + '</h3><div class="scx-sets" data-slug="' + esc(s.slug) + '">' + s.lineup.map(function (l) {
            var v = X.mtz(l.startTime, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
            return '<label class="field"><span class="lbl">' + esc(l.name) + '</span><input class="input" type="time" data-artist="' + esc(l.artistId) + '" data-day="' + esc(l.startTime) + '" value="' + esc(v) + '"></label>';
          }).join('') + '<button class="btn ghost sm" data-scx-o="sets-save" data-v="' + esc(s.slug) + '">Save set times</button></div>';
        }).join('') + '</section>';
  }
  function momentRow(m, slug, who) {
    var when = X.mtz(m.at, { hour: 'numeric', minute: '2-digit' });
    if (m.answer) return '<li class="scx-moment done"><span class="scx-time num">' + esc(when) + '</span><div><b>' + esc(m.answer.title) + '</b> <span class="muted">by ' + esc(m.answer.byArtist) + '</span>' + (m.answer.link ? ' <a href="' + esc(m.answer.link) + '" target="_blank" rel="noopener">Listen</a>' : '') + '<span class="sub">' + (m.asks ? plural(m.asks, 'fan') + ' asked. ' : '') + 'Answered by ' + esc(m.answer.answeredBy) + '</span></div></li>';
    var id = 'scx-m-' + m.ids[0];
    return '<li class="scx-moment"><span class="scx-time num">' + esc(when) + '</span><div><b>' + plural(m.asks, 'fan') + ' asked</b>' + (m.artist ? ' <span class="muted">during ' + esc(m.artist) + '</span>' : '') +
      (m.notes.length ? '<span class="sub">\u201c' + m.notes.map(esc).join('\u201d, \u201c') + '\u201d</span>' : '') +
      '<div class="scx-q-a"><input class="input" id="' + id + '-t" placeholder="Track title"><input class="input" id="' + id + '-b" placeholder="By" value="' + esc(who === 'artist' && OP.artistName ? OP.artistName : '') + '"><input class="input" id="' + id + '-l" placeholder="Link (optional)">' +
      '<button class="btn primary sm" data-scx-' + (who === 'artist' ? 'a' : 'o') + '="m-answer" data-v="' + esc(slug) + '" data-ids="' + esc(m.ids.join(',')) + '" data-id="' + id + '">Tell them</button></div></div></li>';
  }

  var PAGES = { pnl: pagePnl, company: pageCompany, tix: pageTix, recon: pageRecon, crm: pageCrm, artists: pageArtists };

  function reload() { var r = root(); if (r && OP.page) PAGES[OP.page](r); }
  function sendTrackAnswer(btn, base) {
    var id = btn.getAttribute('data-id');
    var title = ($('#' + id + '-t') || {}).value, by = ($('#' + id + '-b') || {}).value, link = ($('#' + id + '-l') || {}).value;
    if (!title || !by) return toast('Add the track title and who it\u2019s by.', true);
    busy(btn, true, 'Sending\u2026');
    var body = { title: title.trim(), byArtist: by.trim(), link: (link || '').trim() || undefined, requestIds: btn.getAttribute('data-ids').split(',') };
    var call = base === 'artist' ? artistApi('/artist/track-ids/' + encodeURIComponent(btn.getAttribute('data-v')), { method: 'POST', body: body }) : oapi('/owner/artists/track-ids/' + encodeURIComponent(btn.getAttribute('data-v')), { method: 'POST', body: body });
    return call.then(function (r) { toast('Sent to ' + plural(r.told, 'fan') + (r.pushed ? ' (' + r.pushed + ' push)' : '') + '.'); return r; }).catch(function (e) { busy(btn, false); toast(e.message, true); });
  }

  function onOwnerClick(e) {
    var b = e.target.closest('[data-scx-o]');
    if (!b) return;
    var act = b.getAttribute('data-scx-o'), v = b.getAttribute('data-v');
    e.preventDefault();
    e.stopPropagation();
    if (act === 'login') {
      busy(b, true, 'Signing in\u2026');
      return X.api('/auth/owner/login', { method: 'POST', body: { email: ($('#scx-o-email') || {}).value, password: ($('#scx-o-pass') || {}).value } }).then(function (d) {
        X.setOwner({ token: d.token, name: d.owner.name, role: d.owner.role });
        toast('Signed in as ' + d.owner.name + '.');
        reload();
      }).catch(function (err) { busy(b, false); toast(err.status === 400 ? 'Enter the email and password.' : err.message, true); });
    }
    if (act === 'retry') return reload();
    if (act === 'dw-close') return closeDrawer();
    if (act === 'demo') {
      var page = OP.page;
      OP.demo[page] = true;
      OP.page = null;
      var nav = $('#ownerNav .nav[data-v="' + page + '"]');
      if (nav) nav.click();
      return;
    }
    if (act === 'live') { var p = b.getAttribute('data-v'); OP.demo[p] = false; return go(p); }
    if (act === 'toshow') { OP.show = v; save('op_show', v); return go('pnl'); }
    if (act === 'go-tix') return go('tix');
    if (act === 'pnl-csv') return download('/owner/books/export.csv?event=' + encodeURIComponent(OP.show), 'pnl-' + OP.show + '.csv');
    if (act === 'co-csv') return download('/owner/books/export.csv', 'subcurrent-company-pnl.csv');
    if (act === 'savedeal') {
      var flat = centsIn($('#scx-v-flat').value || 0), vp = parseInt($('#scx-v-pct').value || '0', 10);
      if (flat == null || !(vp >= 0 && vp <= 100)) return toast('Use a dollar amount and a percent from 0 to 100.', true);
      busy(b, true, 'Saving\u2026');
      return oapi('/owner/shows/' + encodeURIComponent(OP.show) + '/deal', { method: 'PATCH', body: { venueFeeCents: flat, venueFeePct: vp } }).then(function (r) { toast('Venue deal saved. The venue is owed ' + usd(r.venueOwes.total, true) + ' so far.'); reload(); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'savefee') {
      var fp = parseFloat($('#scx-f-pct').value || '0'), ff = centsIn($('#scx-f-flat').value || 0);
      if (!(fp >= 0 && fp <= 30) || ff == null || ff > 5000) return toast('Fee percent from 0 to 30, flat part up to $50.', true);
      busy(b, true, 'Saving\u2026');
      return oapi('/owner/shows/' + encodeURIComponent(OP.show) + '/deal', { method: 'PATCH', body: { fanFeeBps: Math.round(fp * 100), fanFeeCents: ff } }).then(function () { X.dropShowCache(); toast('Fee saved. Fans see the new total on the show page.'); reload(); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'addcost') {
      var amt = centsIn($('#scx-x-amt').value), vendor = $('#scx-x-vendor').value.trim();
      if (!vendor || !amt) return toast('Add who you paid and how much.', true);
      busy(b, true, 'Adding\u2026');
      return oapi('/owner/books/expenses', { method: 'POST', body: { vendor: vendor, category: $('#scx-x-cat').value, amountCents: amt, eventSlug: OP.show } }).then(function () { toast('Added ' + usd(amt, true) + ' to the show.'); reload(); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'refund' || act === 'refund-face') {
      if (!armed(b, 'Tap again to refund')) return;
      busy(b, true, 'Refunding\u2026');
      return oapi('/owner/shows/orders/' + encodeURIComponent(v) + '/refund', { method: 'POST', body: { keepFee: act === 'refund-face' } }).then(function (r) {
        X.dropShowCache();
        toast('Refunded ' + usd(r.refundedCents, true) + (r.stripe === 'mock' ? ' (test payment)' : r.stripe === 'none' ? '' : ' through Stripe') + '. ' + plural(r.voided, 'ticket') + ' voided.');
        reload();
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'cancel') {
      if (!armed(b, 'Tap again: this refunds everyone')) return;
      busy(b, true, 'Cancelling and refunding\u2026');
      return oapi('/owner/shows/' + encodeURIComponent(OP.show) + '/cancel', { method: 'POST', body: { reason: ($('#scx-cancel-why') || {}).value || undefined } }).then(function (r) {
        X.dropShowCache(); OP.data.shows = null;
        toast('Cancelled ' + r.event.title + '. Refunded ' + plural(r.refunded, 'order') + ', ' + usd(r.refundedCents, true) + '. Told ' + plural(r.holders, 'ticket holder') + '.' + (r.failed.length ? ' ' + r.failed.length + ' refund(s) failed: see Reconcile.' : ''), r.failed.length > 0);
        reload();
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'boxsale') {
      var qty = parseInt($('#scx-b-qty').value, 10);
      if (!(qty > 0)) return toast('How many tickets?', true);
      busy(b, true, 'Recording\u2026');
      return oapi('/owner/shows/' + encodeURIComponent(OP.show) + '/box-office', { method: 'POST', body: { tierId: $('#scx-b-tier').value, qty: qty, method: $('#scx-b-method').value, name: $('#scx-b-name').value.trim() || undefined, phone: $('#scx-b-phone').value.trim() || undefined, email: $('#scx-b-email').value.trim() || undefined, smsOptIn: $('#scx-b-sms').checked, admit: $('#scx-b-admit').checked } }).then(function (r) {
        toast('Sold ' + qty + ' at the door for ' + usd(r.order.totalCents, true) + (r.held ? '. The room is full, so they weren\u2019t let in yet.' : r.door ? '. ' + r.door.inside + ' inside now.' : '.'));
        reload();
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'comp') {
      var to = $('#scx-c-to').value.trim();
      if (!to) return toast('Who is it for? Their @handle or email.', true);
      busy(b, true, 'Sending\u2026');
      return oapi('/owner/shows/' + encodeURIComponent(OP.show) + '/comp', { method: 'POST', body: { to: to, tierId: $('#scx-c-tier').value, qty: parseInt($('#scx-c-qty').value, 10) || 1, note: $('#scx-c-note').value.trim() || undefined } }).then(function (r) {
        toast('Comped ' + r.to.name + '. It\u2019s in their tickets' + (r.push && r.push.sent ? ' and they got a push.' : '.'));
        reload();
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    // reconcile
    if (act === 'recon-pick') { OP.show = v; save('op_show', v); return reload(); }
    if (act === 'recon-run') {
      busy(b, true, 'Checking\u2026');
      return oapi('/owner/reconcile/' + encodeURIComponent(OP.show) + '/run', { method: 'POST' }).then(function (r) {
        var done = r.fixed.filter(function (f) { return f.done; });
        toast(r.status === 'balanced' ? 'Balanced. Every number agrees.' + (done.length ? ' Fixed: ' + done.map(function (f) { return f.done; }).join('; ') + '.' : '') : plural(r.issues.length, 'item') + ' to look at.' + (done.length ? ' Fixed on its own: ' + done.map(function (f) { return f.done; }).join('; ') + '.' : ''));
        reload();
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'fix') {
      var issue = OP.data.reconShow && OP.data.reconShow.issues[Number(v)];
      if (!issue || !issue.fix) return;
      if (!issue.fix.safe && !armed(b, 'Tap again to ' + issue.fix.label.charAt(0).toLowerCase() + issue.fix.label.slice(1))) return;
      busy(b, true, 'Fixing\u2026');
      return oapi('/owner/reconcile/' + encodeURIComponent(OP.show) + '/fix', { method: 'POST', body: issue.fix }).then(function (r) { toast(r.done + '.'); reload(); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'recon-sign') {
      busy(b, true, 'Signing off\u2026');
      return oapi('/owner/reconcile/' + encodeURIComponent(OP.show) + '/signoff', { method: 'POST', body: { note: ($('#scx-r-note') || {}).value || undefined } }).then(function () { toast('Signed off. The show\u2019s numbers are final.'); reload(); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'recon-reopen') return oapi('/owner/reconcile/' + encodeURIComponent(OP.show) + '/reopen', { method: 'POST' }).then(function () { toast('Reopened.'); reload(); }).catch(function (err) { toast(err.message, true); });
    if (act === 'recon-csv') return download('/owner/reconcile/' + encodeURIComponent(OP.show) + '/settlement.csv', 'settlement-' + OP.show + '.csv');
    // crm
    if (act === 'crm-seg') { OP.crm.segment = v; return pageCrm(root(), true); }
    if (act === 'crm-sync') { busy(b, true, 'Syncing\u2026'); return oapi('/owner/crm/sync', { method: 'POST' }).then(function (r) { toast('Synced ' + r.fans + ' app accounts and ' + r.walkups + ' walk-up buyers. ' + r.added + ' new.'); pageCrm(root(), true); }).catch(function (err) { busy(b, false); toast(err.message, true); }); }
    if (act === 'crm-csv') return download('/owner/crm/export.csv?' + crmQuery(), 'subcurrent-contacts.csv');
    if (act === 'crm-open') return openContact(v);
    if (act === 'crm-msg') return OP.data.crm ? composer() : null;
    if (act === 'crm-add') {
      return drawer('<h2>Add a contact</h2><p class="small muted">For people met in person or sent over by a venue. Buyers and app sign-ups arrive on their own.</p><div class="scx-form">' +
        '<label class="field"><span class="lbl">Name</span><input class="input" id="scx-n-name"></label><label class="field"><span class="lbl">Phone</span><input class="input" id="scx-n-phone" type="tel"></label>' +
        '<label class="field"><span class="lbl">Email</span><input class="input" id="scx-n-email" type="email"></label><label class="field"><span class="lbl">Tags</span><input class="input" id="scx-n-tags" placeholder="comma separated"></label>' +
        '<label class="scx-check"><input type="checkbox" id="scx-n-sms"> OK to text</label><label class="scx-check"><input type="checkbox" id="scx-n-em"> OK to email</label>' +
        '<label class="field"><span class="lbl">Note</span><textarea class="input" id="scx-n-note" rows="2"></textarea></label><button class="btn primary" data-scx-o="crm-create">Add contact</button></div>');
    }
    if (act === 'crm-create') {
      busy(b, true, 'Adding\u2026');
      var tg = $('#scx-n-tags').value.split(',').map(function (t) { return t.trim(); }).filter(Boolean);
      return oapi('/owner/crm/contacts', { method: 'POST', body: { name: $('#scx-n-name').value.trim() || undefined, phone: $('#scx-n-phone').value.trim() || undefined, email: $('#scx-n-email').value.trim() || undefined, tags: tg.length ? tg : undefined, smsOptIn: $('#scx-n-sms').checked, emailOptIn: $('#scx-n-em').checked, note: $('#scx-n-note').value.trim() || undefined } }).then(function (c) {
        toast('Added ' + c.name + '.'); pageCrm(root(), true); openContact(c.id);
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'ct-save') {
      busy(b, true, 'Saving\u2026');
      var body = { phone: $('#scx-ct-phone').value.trim() || null, email: $('#scx-ct-email').value.trim() || null, tags: $('#scx-ct-tags').value.split(',').map(function (t) { return t.trim(); }).filter(Boolean), smsOptIn: $('#scx-ct-sms').checked, emailOptIn: $('#scx-ct-em').checked, status: $('#scx-ct-dnc').checked ? 'do_not_contact' : 'active', assignedTo: $('#scx-ct-owner').value.trim() || null };
      if ($('#scx-ct-name').value.trim()) body.name = $('#scx-ct-name').value.trim();
      return oapi('/owner/crm/contacts/' + encodeURIComponent(v), { method: 'PATCH', body: body }).then(function () { toast('Saved.'); openContact(v); pageCrm(root(), true); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'ct-ch' || act === 'cm-ch') {
      if (b.disabled) return;
      $$('[data-scx-o="' + act + '"]', b.parentNode).forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      if (act === 'ct-ch') OP.ctChannel = v;
      else { OP.cmChannel = v; var sj = $('#scx-cm-subj'); if (sj) sj.hidden = v !== 'email'; reachPreview(); }
      return;
    }
    if (act === 'ct-send') {
      var msg = $('#scx-ct-msg').value.trim();
      if (!msg) return toast('Write the message first.', true);
      busy(b, true, 'Sending\u2026');
      return oapi('/owner/crm/send', { method: 'POST', body: { channel: OP.ctChannel, text: msg, contactIds: [v] } }).then(function (r) {
        toast(r.sent ? 'Sent' + (r.simulated ? ' (simulated: this channel isn\u2019t connected yet).' : '.') : 'Not sent: they can\u2019t get messages on that channel.', !r.sent);
        openContact(v);
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'cm-send') {
      var text = $('#scx-cm-text').value.trim();
      if (!text) return toast('Write the message first.', true);
      if (!armed(b, 'Tap again to send')) return;
      busy(b, true, 'Sending\u2026');
      var q = OP.crm;
      return oapi('/owner/crm/send', { method: 'POST', body: { channel: OP.cmChannel, text: text, subject: ($('#scx-cm-subj') || {}).value || undefined, segment: q.segment, q: q.q || undefined, tag: q.tag || undefined } }).then(function (r) {
        closeDrawer();
        toast('Sent to ' + r.sent + ' of ' + r.picked + (r.failed ? ', ' + r.failed + ' not delivered' : '') + (r.simulated ? '. Simulated: connect this channel to send for real.' : '.'));
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'ct-log') {
      var note = $('#scx-ct-note').value.trim(), kind = $('#scx-ct-kind').value, due = $('#scx-ct-due').value;
      if (!note) return toast('Write the note first.', true);
      return oapi('/owner/crm/contacts/' + encodeURIComponent(v) + '/activity', { method: 'POST', body: { kind: kind, text: note, dueAt: kind === 'task' && due ? new Date(due + 'T17:00:00').toISOString() : undefined } }).then(function () { openContact(v); if (kind === 'task') pageCrm(root(), true); }).catch(function (err) { toast(err.message, true); });
    }
    if (act === 'task-done') return oapi('/owner/crm/tasks/' + encodeURIComponent(v) + '/done', { method: 'POST' }).then(function () { toast('Done.'); if (OP.contact) openContact(OP.contact); pageCrm(root(), true); }).catch(function (err) { toast(err.message, true); });
    // artists
    if (act === 'a-code') {
      if (!armed(b, 'Tap again: the old code stops working')) return;
      return oapi('/owner/artists/' + encodeURIComponent(v) + '/code', { method: 'POST' }).then(function (r) {
        var box = $('#scx-a-code');
        if (box) box.innerHTML = '<div class="scx-banner"><b>' + esc(r.artist.name) + '\u2019s code: <span class="num scx-code">' + esc(r.code) + '</span></b> Send it to them privately. They sign in on the app\u2019s Profile tab, under \u201cI\u2019m an artist\u201d. It\u2019s shown once.</div>';
        b.textContent = 'New code';
      }).catch(function (err) { toast(err.message, true); });
    }
    if (act === 'q-answer') {
      var ans = ($('#scx-qa-' + v) || {}).value;
      if (!ans || !ans.trim()) return toast('Write the answer first.', true);
      busy(b, true, 'Answering\u2026');
      return oapi('/owner/artists/questions/' + encodeURIComponent(v) + '/answer', { method: 'POST', body: { answer: ans.trim() } }).then(function () { toast('Answered. The fan got a push.'); reload(); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'q-hide') return oapi('/owner/artists/questions/' + encodeURIComponent(v) + '/hide', { method: 'POST' }).then(function () { toast('Hidden.'); reload(); }).catch(function (err) { toast(err.message, true); });
    if (act === 'm-answer') return sendTrackAnswer(b, 'owner').then(function (r) { if (r) reload(); });
    if (act === 'sets-save') {
      var wrap = b.parentNode, sets = $$('input[type=time]', wrap).map(function (i) {
        // Move the set by the change on the clock, so it stays on the show's
        // night whatever time zone this browser is in.
        var base = new Date(i.getAttribute('data-day'));
        var was = X.mtz(base, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).split(':'), now = (i.value || '').split(':');
        var diff = (Number(now[0]) * 60 + Number(now[1])) - (Number(was[0]) * 60 + Number(was[1]));
        if (diff > 720) diff -= 1440; else if (diff < -720) diff += 1440;
        return { artistId: i.getAttribute('data-artist'), startTime: new Date(base.getTime() + diff * 60000).toISOString() };
      });
      return oapi('/owner/artists/set-times/' + encodeURIComponent(v), { method: 'PUT', body: { sets: sets } }).then(function () { toast('Set times saved.'); }).catch(function (err) { toast(err.message, true); });
    }
  }

  function watchOwner() {
    var main = $('#ownerMain');
    if (!main || !mountNav()) return setTimeout(watchOwner, 300);
    document.addEventListener('click', function (e) {
      if (!e.target.closest) return;
      var n = e.target.closest('#ownerNav .nav');
      if (n) {
        var mine = n.getAttribute('data-scx-op'), v = n.getAttribute('data-v');
        if (mine) { e.preventDefault(); e.stopPropagation(); OP.demo = {}; return go(mine); }
        if (LIVE_OVER[v] && !OP.demo[v]) { e.preventDefault(); e.stopPropagation(); return go(v); }
        OP.page = null; // one of the generated pages
        return;
      }
      if (e.target.closest('#ownerView [data-scx-o], #scx-dw [data-scx-o]')) onOwnerClick(e);
    }, true);
    document.addEventListener('change', function (e) {
      if (!OP.page) return;
      if (e.target.matches && e.target.matches('#scx-op [data-scx-pick]')) { OP.show = e.target.value; save('op_show', OP.show); return reload(); }
      if (e.target.id === 'scx-crm-sort') { OP.crm.sort = e.target.value; return pageCrm(root(), true); }
      if (e.target.id === 'scx-crm-tag') { OP.crm.tag = e.target.value; return pageCrm(root(), true); }
    });
    var qt = null;
    document.addEventListener('input', function (e) {
      if (e.target.id !== 'scx-crm-q') return;
      clearTimeout(qt);
      var val = e.target.value;
      qt = setTimeout(function () { OP.crm.q = val.trim(); pageCrm(root(), true); }, 250);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target.closest && e.target.closest('#scx-op tr[data-scx-o]')) { e.preventDefault(); onOwnerClick({ target: e.target, preventDefault: function () {}, stopPropagation: function () {} }); }
      if (e.key === 'Escape' && $('#scx-dw.on')) closeDrawer();
    });
    // The generated portal redraws its page on timers and toasts. Put ours back.
    new MutationObserver(function () {
      if (OP.page && !$('#scx-op', main)) { var keep = OP.data; go(OP.page); OP.data = keep; return; }
      // Back on a generated P&L in demo mode: offer the way back.
      var h = $('.page-h .row', main), cur = $('#ownerNav .nav[aria-current=page]');
      var v = cur && cur.getAttribute('data-v');
      if (!OP.page && v && LIVE_OVER[v] && OP.demo[v] && h && !h.querySelector('[data-scx-o="live"]')) h.insertAdjacentHTML('afterbegin', '<button class="btn primary" data-scx-o="live" data-v="' + v + '">Live numbers</button>');
    }).observe(main, { childList: true });
    // The nav can be rebuilt with the page: keep our entries in it.
    new MutationObserver(function () { mountNav(); if (OP.page) markNav(); }).observe($('#ownerNav'), { childList: true });
  }

  // =====================================================================
  //  FAN APP
  // =====================================================================
  var artistTok = load('artist');
  var F = { artistOpen: null, from: null, dash: false };

  function artistApi(path, opts) {
    if (!artistTok) return Promise.reject(new Error('Sign in as an artist first.'));
    return X.api(path, opts, artistTok.token).catch(function (e) { if (e.status === 401) { artistTok = null; save('artist', null); } throw e; });
  }
  function fanGet(path) { return X.fanApi(path); }

  // ---------- Track ID on the show page ----------
  var tidCache = {};
  function showExtra(e, el) {
    if (!el) return;
    var lineup = e.lineup.filter(function (l) { return l.artistId; });
    var paint = function (d) {
      if (!el.isConnected) return;
      var answered = d.moments.filter(function (m) { return m.answer; }), waiting = d.moments.filter(function (m) { return !m.answer && m.asks; });
      var live = d.window.live && e.status !== 'cancelled';
      el.innerHTML = '<div class="blockx t3 scx-tid"><h3>Track ID</h3>' +
        (live ? '<p class="small muted">Hear something you need? Tap it while it plays. Whoever\u2019s on gets one question for everyone who asked.</p>' +
            '<input class="input" id="scx-tid-note" maxlength="140" placeholder="Anything to go on? (optional: \u201cthe one with the vocal chop\u201d)"><button class="btn primary block" data-scx-f="tid">What\u2019s this track?</button>'
          : new Date(d.window.open) > Date.now() ? '<p class="small muted">Opens when doors open. During a set, tap it when you hear a track you need, and the artist tells everyone who asked.</p>'
          : answered.length ? '' : '<p class="small muted">Nobody asked for a track ID this night.</p>') +
        (answered.length || waiting.length ? '<ul class="scx-moments">' + answered.concat(waiting).sort(function (a, b) { return new Date(b.at) - new Date(a.at); }).map(function (m) {
          var when = X.mtz(m.at, { hour: 'numeric', minute: '2-digit' });
          return m.answer
            ? '<li class="scx-moment done' + (m.mine ? ' mine' : '') + '"><span class="scx-time num">' + esc(when) + '</span><div><b>' + esc(m.answer.title) + '</b> <span class="muted">by ' + esc(m.answer.byArtist) + '</span>' + (m.answer.link ? ' <a href="' + esc(m.answer.link) + '" target="_blank" rel="noopener">Listen</a>' : '') + '<span class="sub">' + (m.answer.fromArtist ? 'From ' + esc(m.answer.answeredBy) : 'From the Subcurrent team') + (m.mine ? ', you asked' : '') + '</span></div></li>'
            : '<li class="scx-moment' + (m.mine ? ' mine' : '') + '"><span class="scx-time num">' + esc(when) + '</span><div><b>' + plural(m.asks, 'fan') + ' asked</b><span class="sub">Waiting on ' + esc(m.artist || 'the artist') + (m.mine ? '. You\u2019ll get a push.' : '') + '</span></div></li>';
        }).join('') + '</ul>' : '') + '</div>' +
        (lineup.length ? '<div class="blockx t3"><h3>Ask the artists</h3><p class="small muted">Questions get upvoted, and the artists answer the top ones in public.</p><div class="scx-chips">' + lineup.map(function (l) { return '<button class="chip scx-ask" data-scx-artist="' + esc(l.artistId) + '">' + esc(l.artist) + '</button>'; }).join('') + '</div></div>' : '');
    };
    if (tidCache[e.slug]) paint(tidCache[e.slug]);
    var tok = X.fan();
    X.api('/artists/track-ids/' + encodeURIComponent(e.slug), {}, tok && tok.token).then(function (d) { tidCache[e.slug] = d; paint(d); }).catch(function () { el.innerHTML = ''; });
  }

  // ---------- artist page ----------
  function openArtist(id, from) {
    var body = $('#appBody');
    if (!body) return;
    F.from = from !== undefined ? from : X.showOpen();
    X.leaveShow();
    F.artistOpen = id;
    if (!F.cache || F.cache.artist.id !== id) body.innerHTML = '<div id="scx-artist"><div class="topbar"><button class="icon-btn" data-scx-f="back" aria-label="Back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"></path></svg></button><span class="topbar-t">Artist</span></div><p class="muted" style="padding:20px">Loading\u2026</p></div>';
    else paintArtist(F.cache);
    body.scrollTop = 0;
    fanGet('/artists/' + encodeURIComponent(id)).then(function (d) { F.cache = d; if (F.artistOpen === id) paintArtist(d); }).catch(function (e) { toast(e.message, true); });
  }
  function paintArtist(d) {
    var body = $('#appBody');
    if (!body) return;
    var a = d.artist;
    var initials = a.name.split(/\s+/).map(function (w) { return w[0]; }).join('').slice(0, 2).toUpperCase();
    body.innerHTML = '<div id="scx-artist"><div class="topbar"><button class="icon-btn" data-scx-f="back" aria-label="Back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"></path></svg></button><span class="topbar-t">' + esc(a.name) + '</span></div>' +
      '<div class="scx-a-head"><span class="av scx-a-av" aria-hidden="true">' + esc(initials) + '</span><div><h1 class="h1">' + esc(a.name) + (a.verified ? ' <span class="scx-tick" aria-label="Verified artist" title="Verified artist">\u2713</span>' : '') + '</h1><p class="small muted">' + esc([a.genre, plural(a.followers, 'follower')].filter(Boolean).join(', ')) + '</p></div>' +
        '<button class="btn ' + (a.following ? 'ghost' : 'primary') + ' sm" data-scx-f="follow" data-v="' + esc(a.id) + '">' + (a.following ? 'Following' : 'Follow') + '</button></div>' +
      (a.bio ? '<p class="scx-a-bio">' + esc(a.bio) + '</p>' : '') +
      (a.soundcloudUrl ? '<p><a class="btn ghost sm" href="' + esc(a.soundcloudUrl) + '" target="_blank" rel="noopener">Listen on SoundCloud</a></p>' : '') +
      (d.shows.length ? '<div class="blockx t3"><h3>Playing</h3>' + d.shows.map(function (s) { return '<button class="set scx-set" data-scx-show="' + esc(s.slug) + '"><span class="num">' + esc(X.mtz(s.startAt, { day: 'numeric' })) + '</span><b>' + esc(s.title) + '</b><span class="chip">' + esc(X.mtz(s.startAt, { month: 'short' })) + '</span></button>'; }).join('') + '</div>' : '') +
      '<div class="blockx t3" id="scx-ask"><h3>Ask ' + esc(a.name) + '</h3><p class="small muted">Upvote the questions you want answered. ' + esc(a.name) + ' answers the top ones here, and you get a push when yours is.</p>' +
        '<textarea class="input" id="scx-q-text" rows="2" maxlength="280" placeholder="What do you want to know?"></textarea><button class="btn primary block" data-scx-f="ask" data-v="' + esc(a.id) + '">Ask</button>' +
        (d.questions.length ? '<ul class="scx-qs">' + d.questions.map(function (q) {
          return '<li class="scx-qi' + (q.answer ? ' done' : '') + '"><button class="scx-vote" data-scx-f="vote" data-v="' + esc(q.id) + '" aria-pressed="' + q.voted + '" aria-label="Upvote, ' + q.votes + ' so far"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5l7 8h-4.5v6h-5v-6H5z"></path></svg><b class="num">' + q.votes + '</b></button>' +
            '<div><b>' + esc(q.text) + '</b><span class="sub">' + esc(q.by) + (q.mine ? ' (you)' : '') + ', ' + esc(ago(q.at).toLowerCase()) + '</span>' + (q.answer ? '<p class="scx-ans"><span class="strong">' + esc(a.name) + ':</span> ' + esc(q.answer) + '</p>' : '') + '</div></li>';
        }).join('') + '</ul>' : '<p class="small muted">No questions yet. Be first.</p>') + '</div>' +
      (d.trackIds.length ? '<div class="blockx t3"><h3>Track IDs</h3><ul class="scx-moments">' + d.trackIds.map(function (t) { return '<li class="scx-moment done"><span class="scx-time num">' + esc(X.mtz(t.playedAt, { month: 'short', day: 'numeric' })) + '</span><div><b>' + esc(t.title) + '</b> <span class="muted">by ' + esc(t.byArtist) + '</span>' + (t.link ? ' <a href="' + esc(t.link) + '" target="_blank" rel="noopener">Listen</a>' : '') + '</div></li>'; }).join('') + '</ul></div>' : '') +
      (d.posts.length ? '<div class="blockx t3"><h3>Posts</h3>' + d.posts.map(function (p) { return '<p class="scx-post">' + esc(p.text) + '<span class="sub">' + esc(ago(p.createdAt)) + '</span></p>'; }).join('') + '</div>' : '') + '</div>';
  }
  function leaveArtist() {
    F.artistOpen = null;
    var back = F.from;
    F.from = null;
    if (back) X.openShow(back);
    else { var t = $('#app [data-act=tab][data-v=msgs]'); if (t) t.click(); }
  }

  // ---------- feed, messages and profile additions ----------
  function curTab() { var b = $('#tabbar [aria-current=page]'); return b && b.getAttribute('data-v'); }
  var feedArtists = null, feedAt = 0, artistsList = null, artistsAt = 0;
  function decorateTabs() {
    var body = $('#appBody');
    if (!body || F.artistOpen || F.dash || X.showOpen()) return;
    var tab = curTab();
    if (tab === 'feed' && !$('#scx-fa', body)) {
      var anchor = $('.chips-row', body);
      if (!anchor) return;
      anchor.insertAdjacentHTML('afterend', '<section id="scx-fa" class="scx-fa" hidden></section>');
      var fill = function (posts) {
        var el = $('#scx-fa');
        if (!el) return;
        if (!posts.length) { el.hidden = true; return; }
        el.hidden = false;
        el.innerHTML = '<h2 class="scx-fa-h">From the artists</h2>' + posts.slice(0, 4).map(function (p) {
          return '<article class="post t3 scx-apost"><div class="post-h"><span class="av" aria-hidden="true">' + esc(p.author.slice(0, 2).toUpperCase()) + '</span><div><b class="strong">' + esc(p.author) + ' <span class="scx-tick" aria-label="Verified artist">\u2713</span></b><span class="small muted">' + esc(ago(p.createdAt)) + (p.audience === 'attended' ? ', only for people who were there' : '') + '</span></div></div><p>' + esc(p.text) + '</p>' +
            (p.artistId ? '<button class="btn ghost sm" data-scx-artist="' + esc(p.artistId) + '">Ask ' + esc(p.author.split(' ')[0]) + ' something</button>' : '') + '</article>';
        }).join('');
      };
      if (feedArtists && Date.now() - feedAt < 60000) fill(feedArtists);
      else fanGet('/feed').then(function (d) { feedArtists = d.posts.filter(function (p) { return p.fromArtist; }); feedAt = Date.now(); fill(feedArtists); }).catch(function () {});
    }
    if (tab === 'msgs' && !$('#scx-ma', body)) {
      var list = $('#thList', body);
      if (!list) return;
      list.insertAdjacentHTML('beforebegin', '<section id="scx-ma" class="scx-ma" hidden></section>');
      var fillA = function (arts) {
        var el = $('#scx-ma');
        if (!el || !arts.length) return;
        el.hidden = false;
        el.innerHTML = '<h2 class="scx-fa-h">Artists</h2><p class="small muted">Ask the artists on your lineups. The most upvoted questions get answered.</p><div class="scx-arow">' + arts.slice(0, 12).map(function (a) {
          return '<button class="scx-acard t3" data-scx-artist="' + esc(a.id) + '"><span class="av" aria-hidden="true">' + esc(a.name.split(/\s+/).map(function (w) { return w[0]; }).join('').slice(0, 2).toUpperCase()) + '</span><b>' + esc(a.name) + '</b><span class="sub">' + (a.answered ? plural(a.answered, 'answer') : 'Ask something') + '</span></button>';
        }).join('') + '</div>';
      };
      if (artistsList && Date.now() - artistsAt < 60000) fillA(artistsList);
      else fanGet('/artists').then(function (l) { artistsList = l; artistsAt = Date.now(); fillA(l); }).catch(function () {});
    }
    if (tab === 'profile' && !$('#scx-ap', body)) {
      var btns = $('.pf-btns', body);
      if (!btns) return;
      btns.insertAdjacentHTML('afterend', '<div id="scx-ap" class="list-row scx-ap"><span><b class="strong">' + (artistTok ? 'Artist dashboard: ' + esc(artistTok.name) : 'I\u2019m an artist') + '</b><br><span class="small muted">' + (artistTok ? 'Track IDs, fan questions and posts to your crowd' : 'Sign in with the code from the Subcurrent team') + '</span></span><button class="btn ' + (artistTok ? 'primary' : 'ghost') + ' sm" data-scx-f="dash">' + (artistTok ? 'Open' : 'Sign in') + '</button></div>');
    }
  }

  // ---------- artist dashboard (in the fan app) ----------
  function openDash() {
    var body = $('#appBody');
    if (!body) return;
    F.dash = true;
    if (!artistTok) {
      body.innerHTML = '<div id="scx-dash"><div class="topbar"><button class="icon-btn" data-scx-f="dash-back" aria-label="Back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"></path></svg></button><span class="topbar-t">Artist sign-in</span></div>' +
        '<div class="blockx t3"><h3>Sign in with your code</h3><p class="small muted">The Subcurrent team sends it to you. It looks like ABCD-1234.</p><input class="input" id="scx-a-codein" autocomplete="one-time-code" placeholder="Your code" autocapitalize="characters"><button class="btn primary block" data-scx-f="a-login">Sign in</button></div></div>';
      return;
    }
    body.innerHTML = '<div id="scx-dash"><div class="topbar"><button class="icon-btn" data-scx-f="dash-back" aria-label="Back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"></path></svg></button><span class="topbar-t">' + esc(artistTok.name) + '</span></div><p class="muted" style="padding:20px">Loading\u2026</p></div>';
    artistApi('/artist/me').then(paintDash).catch(function (e) { toast(e.message, true); openDash(); });
  }
  function paintDash(d) {
    var body = $('#appBody');
    if (!body || !F.dash) return;
    OP.artistName = d.artist.name;
    var waitingQ = d.questions.filter(function (q) { return !q.answer; });
    var shows = d.shows.filter(function (s) { return s.moments.length; });
    body.innerHTML = '<div id="scx-dash"><div class="topbar"><button class="icon-btn" data-scx-f="dash-back" aria-label="Back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"></path></svg></button><span class="topbar-t">' + esc(d.artist.name) + '</span></div>' +
      '<div class="pf-stats"><div><b class="num">' + d.artist.followers + '</b><span>Followers</span></div><div><b class="num">' + waitingQ.length + '</b><span>Questions</span></div><div><b class="num">' + shows.reduce(function (n, s) { return n + s.moments.filter(function (m) { return !m.answer && m.asks; }).length; }, 0) + '</b><span>Track IDs</span></div></div>' +
      '<div class="blockx t3"><h3>Post to your fans</h3><textarea class="input" id="scx-ap-text" rows="3" maxlength="2000" placeholder="New ID, a thank-you, a link to the set\u2026"></textarea>' +
        '<label class="field"><span class="lbl">Who sees it</span><select class="input" id="scx-ap-aud"><option value="all">Everyone (your followers get a push)</option>' + d.shows.map(function (s) { return '<option value="attended:' + esc(s.slug) + '">Only people who were at ' + esc(s.title) + '</option>'; }).join('') + '</select></label>' +
        '<button class="btn primary block" data-scx-f="a-post">Post</button></div>' +
      '<div class="blockx t3"><h3>Track ID</h3>' + (shows.length ? shows.map(function (s) { return '<p class="strong">' + esc(s.title) + '</p><ul class="scx-moments">' + s.moments.map(function (m) { return momentRow(m, s.slug, 'artist'); }).join('') + '</ul>'; }).join('') : '<p class="small muted">When fans ask what you\u2019re playing, the moments show up here. One answer reaches everyone who asked.</p>') + '</div>' +
      '<div class="blockx t3"><h3>Fan questions</h3>' + (d.questions.length ? '<ul class="scx-qs">' + d.questions.map(function (q) {
        return '<li class="scx-qi' + (q.answer ? ' done' : '') + '"><span class="scx-vote static"><b class="num">' + q.votes + '</b></span><div><b>' + esc(q.text) + '</b><span class="sub">' + esc(q.by + ', ' + ago(q.at).toLowerCase()) + '</span>' +
          (q.answer ? '<p class="scx-ans"><span class="strong">You:</span> ' + esc(q.answer) + '</p>' : '<textarea class="input" id="scx-aq-' + esc(q.id) + '" rows="2" placeholder="Your answer, in public"></textarea><button class="btn ghost sm" data-scx-f="a-answer" data-v="' + esc(q.id) + '">Answer</button>') + '</div></li>';
      }).join('') + '</ul>' : '<p class="small muted">No questions yet.</p>') + '</div>' +
      '<div class="blockx t3"><h3>Your profile</h3><textarea class="input" id="scx-ab-bio" rows="3" maxlength="500" placeholder="A line or two for your page">' + esc(d.artist.bio || '') + '</textarea>' +
        '<input class="input" id="scx-ab-sc" placeholder="SoundCloud link" value="' + esc(d.artist.soundcloudUrl || '') + '"><button class="btn ghost sm" data-scx-f="a-bio">Save profile</button> <button class="btn ghost sm" data-scx-f="a-out">Sign out</button></div></div>';
  }

  function onFanClick(e) {
    var b = e.target.closest('[data-scx-f], [data-scx-a]');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    var act = b.getAttribute('data-scx-f') || b.getAttribute('data-scx-a'), v = b.getAttribute('data-v');
    if (act === 'tid') {
      var slug = X.showOpen();
      if (!slug) return;
      busy(b, true, 'Asking\u2026');
      return X.fanApi('/artists/track-ids/' + encodeURIComponent(slug), { method: 'POST', body: { note: ($('#scx-tid-note') || {}).value || undefined } }).then(function (r) {
        tidCache[slug] = null;
        toast(r.answer ? 'Already answered: ' + r.answer.title + ' by ' + r.answer.byArtist + '.' : r.already ? 'Got it. You already asked about this one.' : 'Asked' + (r.playing ? ' ' + r.playing : '') + '. You\u2019ll get a push with the answer.');
        X.openShow(slug);
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'back') return leaveArtist();
    if (act === 'follow') {
      return X.fanApi('/follows', { method: 'POST', body: { target: 'artist:' + v } }).then(function (r) {
        F.cache.artist.following = r.following; F.cache.artist.followers = r.followers;
        paintArtist(F.cache);
        toast(r.following ? 'Following. Their posts reach you first.' : 'Unfollowed.');
      }).catch(function (err) { toast(err.message, true); });
    }
    if (act === 'ask') {
      var text = ($('#scx-q-text') || {}).value || '';
      if (text.trim().length < 3) return toast('Write a question first.', true);
      busy(b, true, 'Asking\u2026');
      return X.fanApi('/artists/' + encodeURIComponent(v) + '/questions', { method: 'POST', body: { text: text.trim() } }).then(function (r) {
        toast(r.held ? 'Held for review before it shows.' : 'Asked. Get people to upvote it.');
        F.cache = null; openArtist(v, F.from);
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'vote') {
      return X.fanApi('/artists/questions/' + encodeURIComponent(v) + '/vote', { method: 'POST' }).then(function (r) {
        var q = F.cache.questions.filter(function (x) { return x.id === v; })[0];
        if (q) { q.votes = r.votes; q.voted = r.voted; }
        paintArtist(F.cache);
      }).catch(function (err) { toast(err.message, true); });
    }
    if (act === 'dash') return openDash();
    if (act === 'dash-back') { F.dash = false; var t = $('#app [data-act=tab][data-v=profile]'); if (t) t.click(); return; }
    if (act === 'a-login') {
      var code = ($('#scx-a-codein') || {}).value || '';
      busy(b, true, 'Signing in\u2026');
      return X.api('/artist/login', { method: 'POST', body: { code: code.trim() } }).then(function (r) {
        artistTok = { token: r.token, name: r.artist.name, id: r.artist.id };
        save('artist', artistTok);
        toast('Signed in as ' + r.artist.name + '.');
        openDash();
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'a-out') { artistTok = null; save('artist', null); F.dash = false; toast('Signed out.'); var p = $('#app [data-act=tab][data-v=profile]'); if (p) p.click(); return; }
    if (act === 'a-post') {
      var txt = ($('#scx-ap-text') || {}).value || '', aud = ($('#scx-ap-aud') || {}).value || 'all';
      if (!txt.trim()) return toast('Write the post first.', true);
      busy(b, true, 'Posting\u2026');
      var att = aud.indexOf('attended:') === 0;
      return artistApi('/artist/posts', { method: 'POST', body: { text: txt.trim(), audience: att ? 'attended' : 'all', eventSlug: att ? aud.slice(9) : undefined } }).then(function (r) {
        feedArtists = null;
        toast('Posted. It reaches ' + plural(r.reach, att ? 'fan who was there' : 'follower', att ? 'fans who were there' : 'followers') + '.');
        openDash();
      }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'a-answer') {
      var ans = ($('#scx-aq-' + v) || {}).value || '';
      if (!ans.trim()) return toast('Write your answer first.', true);
      busy(b, true, 'Answering\u2026');
      return artistApi('/artist/questions/' + encodeURIComponent(v) + '/answer', { method: 'POST', body: { answer: ans.trim() } }).then(function () { toast('Answered. They got a push.'); openDash(); }).catch(function (err) { busy(b, false); toast(err.message, true); });
    }
    if (act === 'a-bio') {
      return artistApi('/artist/me', { method: 'PATCH', body: { bio: ($('#scx-ab-bio') || {}).value || '', soundcloudUrl: (($('#scx-ab-sc') || {}).value || '').trim() } }).then(function () { toast('Profile saved.'); }).catch(function (err) { toast(err.message, true); });
    }
    if (act === 'm-answer') return sendTrackAnswer(b, 'artist').then(function (r) { if (r) openDash(); });
  }

  function watchFan() {
    var body = $('#appBody');
    if (!body) return setTimeout(watchFan, 300);
    document.addEventListener('click', function (e) {
      if (!e.target.closest) return;
      if (e.target.closest('[data-scx-show]')) { F.artistOpen = null; F.dash = false; }
      // [data-scx-artist] anywhere is opened by connect.js's handler (it calls SCXF.openArtist).
      if (e.target.closest('[data-scx-f], [data-scx-a]')) return onFanClick(e);
      // The app's own buttons leave the artist page and the dashboard.
      if ((F.artistOpen || F.dash) && e.target.closest('#app [data-act]')) { F.artistOpen = null; F.dash = false; }
    }, true);
    new MutationObserver(function () {
      if (F.artistOpen && !$('#scx-artist', body) && !$('#scx-show', body)) { if (F.cache && F.cache.artist.id === F.artistOpen) paintArtist(F.cache); return; }
      if (F.dash && !$('#scx-dash', body)) return openDash();
      decorateTabs();
    }).observe(body, { childList: true });
    decorateTabs();
  }

  window.SCXF = { showExtra: showExtra, openArtist: openArtist };
  watchOwner();
  watchFan();
  // The show page may already be open (a deep link): add its extras now.
  if (X.showOpen()) X.openShow(X.showOpen());
})();
