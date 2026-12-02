// Radar Senja dashboard. Reads window.RADAR (written beside dashboard/ by
// main.ts) and renders the board, filters, sort, live-token tab, model panel
// and per-protocol detail. No network: every number shown is in data.js.
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) return;
  var M = D.model;
  var compByCat = {};
  D.comparables.forEach(function (c) { compByCat[c[0]] = c; });
  var wlSet = {};
  D.watchlist.forEach(function (s) { wlSet[s] = true; });
  var state = { q: '', cat: 'all', flag: 'all', wl: false, preOnly: true, tab: 'pre', sort: 'implied', dir: -1, sel: null };

  function usd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n).toLocaleString('en-US');
  }
  function pct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : n < 0 ? '\u2212' : '') + Math.abs(n).toFixed(2) + '%';
  }
  function ageFmt(d) {
    if (d === null || d === undefined) return 'unknown';
    if (d >= 365) return (d / 365).toFixed(1) + 'y';
    return d + 'd';
  }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  // One row, as an object, from its compact array form in data.js.
  function rowOf(a) {
    return { rank: a[0], slug: a[1], name: a[2], cat: D.cats[a[3]] || 'Other', chain: a[4], tvl: a[5], chg: a[6], age: a[7], implied: a[8], mult: a[9], gmult: a[10], mmult: a[11], bits: a[12] };
  }
  // The model's own arithmetic, rerun in the page from the row's figures
  // and the runtime comparables table — so the page and board.json agree.
  function multFor(cat) {
    var c = compByCat[cat];
    if (c && c[1] >= 5) return Math.min(1, Math.max(0.03, c[2]));
    return Math.min(1, Math.max(0.03, M.global_median));
  }
  function impliedOf(r) {
    var g = Math.min(M.growth_cap, Math.max(M.growth_floor, r.chg === null ? 0 : r.chg));
    var gm = 1 + (g / 100) * M.growth_weight;
    var age = r.age === null ? M.unknown_age_days : r.age;
    var mm = M.maturity_floor + (Math.min(Math.max(age, 0), M.maturity_days) / M.maturity_days) * M.maturity_range;
    return Math.max(1, Math.round(r.tvl * multFor(r.cat) * gm * mm));
  }

  // Farm plan: the same derivation main.ts writes to board.json — category,
  // chain, TVL and age decide the action, capital, hold and every cost/time.
  function capFor(tvl) { return tvl >= 5e9 ? 250 : tvl >= 1e9 ? 150 : tvl >= 1e8 ? 100 : 50; }
  function holdFor(age) { return age === null ? 30 : age < 180 ? 60 : age < 365 ? 45 : 30; }
  function step(t, c, tm) { var s = t + ' Cost: ' + c + '. Time: ' + tm + '.'; return s.length > 600 ? s.slice(0, 596) + '...' : s; }
  var FAMS = [
    { k: ['lend', 'cdp', 'collateral'], a: function (n, c, ch) { return 'Supply $' + c + ' of USDC to ' + n + ' on ' + ch + ' and keep the position open.'; }, g: 4, m: 15, w: 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.', cw: 'about $2 of gas a week' },
    { k: ['dex', 'liquidity manager'], a: function (n, c, ch) { return 'Provide $' + c + ' of liquidity to ' + n + "'s main pool on " + ch + ' and keep the position open.'; }, g: 4, m: 15, w: 'Rebalance or top up the pool position once a week and keep some volume in it.', cw: 'about $3 of gas a week' },
    { k: ['yield', 'farm'], a: function (n, c, ch) { return 'Deposit $' + c + ' of USDC into ' + n + "'s main vault on " + ch + ' and keep the shares.'; }, g: 4, m: 15, w: 'Compound the yield or add a small top-up once a week.', cw: 'about $2 of gas a week' },
    { k: ['rwa'], a: function (n, c, ch) { return 'Mint $' + c + " of the protocol's yield asset on " + ch + ' through ' + n + ' and hold it.'; }, g: 6, m: 20, w: "Check the yield accrual and the asset's backing report once a week.", cw: 'nothing to check' },
    { k: ['curator', 'allocator'], a: function (n, c, ch) { return 'Deposit $' + c + ' into a ' + n + ' vault on ' + ch + ' and keep the shares.'; }, g: 4, m: 15, w: "Review the vault's curator allocation once a week and stay in the vault.", cw: 'nothing to check' },
    { k: ['basis'], a: function (n, c, ch) { return 'Deposit $' + c + " of USDC into " + n + "'s basis vault on " + ch + ' and keep the position open.'; }, g: 5, m: 15, w: "Check the funding rate and the vault's hedge once a week.", cw: 'nothing to check' },
    { k: ['derivative', 'prediction'], a: function (n, c, ch) { return 'Deposit $' + c + ' of USDC as margin on ' + n + ' and open one small hedge.'; }, g: 5, m: 20, w: 'Manage the open position once a week and keep margin above the minimum.', cw: 'about $3 of gas a week' },
    { k: ['stak', 'restak'], a: function (n, c, ch) { return 'Stake $' + c + " of the chain's staking asset through " + n + ' and keep the receipt.'; }, g: 4, m: 15, w: 'Check the staking rewards and the validator set once a week.', cw: 'nothing to check' },
    { k: ['\u0000chain'], a: function (n, c, ch) { return 'Bridge $' + c + ' of USDC to ' + ch + ' and use it in ' + n + "'s flagship app."; }, g: 8, m: 20, w: function (n, ch) { return 'Make one transaction a week in an app on ' + ch + '.'; }, cw: 'about $2 of gas a week' },
    { k: ['stable'], a: function (n, c, ch) { return 'Mint or deposit $' + c + ' of the stable asset through ' + n + ' on ' + ch + '.'; }, g: 4, m: 15, w: 'Check the peg and the backing once a week and keep the position.', cw: 'nothing to check' },
    { k: ['payment'], a: function (n, c, ch) { return 'Fund a ' + n + ' wallet on ' + ch + ' with $' + c + ' and make one payment.'; }, g: 2, fee: true, m: 15, w: function (n) { return 'Send or receive one payment a week through ' + n + '.'; }, cw: 'about $1 of fees a week' },
    { k: ['insurance'], a: function (n, c, ch) { return 'Buy $' + c + ' of cover from ' + n + ' on ' + ch + ' and keep the policy.'; }, g: 4, m: 15, w: 'Check the cover status and the claims window once a week.', cw: 'nothing to check' },
    { k: ['governance'], a: function (n, c, ch) { return 'Deposit $' + c + ' into ' + n + ' on ' + ch + ' and delegate the voting power.'; }, g: 4, m: 15, w: function (n) { return 'Vote on one proposal a week through ' + n + '.'; }, cw: 'about $2 of gas a week' }
  ];
  var GEN = { a: function (n, c, ch) { return 'Deposit $' + c + ' of USDC into ' + n + ' on ' + ch + ' and keep the position open.'; }, g: 4, m: 15, w: 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.', cw: 'about $2 of gas a week' };
  function famFor(cat) {
    var c = (cat || '').toLowerCase();
    for (var i = 0; i < FAMS.length; i++) {
      var f = FAMS[i];
      if (f.k[0] === '\u0000chain') { if (c === 'chain') return f; continue; }
      for (var j = 0; j < f.k.length; j++) if (c.indexOf(f.k[j]) >= 0) return f;
    }
    return GEN;
  }
  function farmSteps(r) {
    var chain = r.chain || 'its main chain';
    var cap = capFor(r.tvl), hold = holdFor(r.age), f = famFor(r.cat);
    // Precedence (§7.3): blanket gas = cap >= 150 ? 8 : f.g wins over the per-family gas.
    var gas = cap >= 150 ? 8 : f.g;
    var unit = f.fee ? 'of fees' : 'of gas';
    var w3 = typeof f.w === 'function' ? f.w(r.name, chain) : f.w;
    return [
      step('Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', 'under $3 of gas for the first transaction', '5 minutes'),
      step(f.a(r.name, cap, chain), '$' + cap + ' of capital and about $' + gas + ' ' + unit, f.m + ' minutes to set up'),
      step(w3, f.cw, '10 minutes a week'),
      step('Hold the position for at least ' + hold + ' days so the activity is counted in more than one snapshot.', 'the $' + cap + ' stays in the position', hold + ' days'),
      step("Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.", 'no fee to check, and never pay to claim', '10 minutes'),
      step('Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.', 'nothing but the log', '5 minutes')
    ];
  }
  var FLAG_TEXT = {
    1: 'Stablecoin-adjacent: the implied value is the protocol/governance value, not the value of the pegged asset. Any token would not be the stablecoin itself.',
    2: 'Bitcoin payment infrastructure with no token by design; no token is promised. The ranking measures network scale, not launch probability.',
    4: 'Very young (under 90 days on record): TVL and age are untested; the maturity factor already discounts it.',
    8: 'Running over 3 years with no token: full maturity, but the longer it runs without one, the more the question matters why there is no token yet.',
    16: 'Age unrecorded — maturity uses the median candidate age (' + M.unknown_age_days + ' days), not its real age.',
    32: 'Seven-day growth outside the clamp bounds — the raw figure is shown, the calculation uses the cap.',
    64: 'No seven-day growth data — growth multiplier 1.00 (neutral).',
    128: 'This category has fewer than 5 token-bearing comparables, so it uses the global median ' + M.global_median.toFixed(4) + '.',
    256: 'TVL concentrated on a single chain.'
  };

  // ---- state / hash
  function readHash() {
    var p = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    if (p.get('q')) state.q = p.get('q');
    if (p.get('category')) state.cat = p.get('category');
    if (p.get('flag')) state.flag = p.get('flag');
    if (p.get('wl')) state.wl = p.get('wl') === '1';
    if (p.get('tab')) state.tab = p.get('tab');
    if (p.get('p')) state.sel = p.get('p');
  }
  function writeHash() {
    var p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.cat !== 'all') p.set('category', state.cat);
    if (state.flag !== 'all') p.set('flag', state.flag);
    if (state.wl) p.set('wl', '1');
    if (state.tab !== 'pre') p.set('tab', state.tab);
    if (state.sel) p.set('p', state.sel);
    var s = p.toString();
    window.history.replaceState(null, '', s ? '#' + s : window.location.pathname + window.location.search);
  }

  // ---- filtering / sorting
  function visible() {
    var q = state.q.trim().toLowerCase();
    return D.rows.map(rowOf).filter(function (r) {
      if (state.cat !== 'all' && r.cat !== state.cat) return false;
      if (state.wl && !wlSet[r.slug]) return false;
      if (state.flag === 'flagged' && !r.bits) return false;
      if (state.flag === 'unflagged' && r.bits) return false;
      if (!q) return true;
      return (r.name + ' ' + r.slug + ' ' + r.cat + ' ' + (r.chain || '')).toLowerCase().indexOf(q) >= 0;
    });
  }
  function sorted(list) {
    var k = state.sort, dir = state.dir;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (k === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
      else if (k === 'tvl') { av = a.tvl; bv = b.tvl; }
      else if (k === 'growth') { av = a.chg === null ? -Infinity : a.chg; bv = b.chg === null ? -Infinity : b.chg; }
      else if (k === 'age') {
        // Null age sorts last in both directions (unknown, not oldest).
        if (a.age === null && b.age === null) return a.slug < b.slug ? -1 : 1;
        if (a.age === null) return 1;
        if (b.age === null) return -1;
        av = a.age; bv = b.age;
      }
      else if (k === 'mult') { av = a.mult; bv = b.mult; }
      else if (k === 'rank') { av = a.rank; bv = b.rank; }
      else { av = a.implied; bv = b.implied; }
      if (av < bv) return -dir;
      if (av > bv) return dir;
      return a.slug < b.slug ? -1 : 1;
    });
  }

  // ---- render
  var $ = function (id) { return document.getElementById(id); };
  var maxImplied = D.rows.length ? D.rows[0][8] : 1;
  function badge(r) {
    var s = '';
    if (wlSet[r.slug]) s += '<span class="badge wl">WATCHLIST</span>';
    if (r.bits) s += '<span class="badge flag">\u2691 FLAG</span>';
    return s;
  }
  function renderBoard() {
    var list = sorted(visible());
    var tb = $('board-body');
    $('board-empty').hidden = list.length > 0;
    $('board-table').style.display = list.length ? '' : 'none';
    tb.innerHTML = list.map(function (r) {
      var g = r.chg === null ? 'n/a' : pct(r.chg);
      var gc = r.chg === null ? '' : r.chg >= 0 ? 'pos' : 'neg';
      return '<tr tabindex="0" data-slug="' + esc(r.slug) + '" data-sel="' + (state.sel === r.slug) + '">' +
        '<td class="num">' + r.rank + '</td>' +
        '<td><div class="name"><b>' + esc(r.name) + '</b>' + badge(r) + '<span class="sub">' + esc(r.cat) + ' \u00b7 ' + esc(r.chain || 'an unnamed chain') + '</span></div></td>' +
        '<td><div class="bar" aria-hidden="true"><i></i></div><span class="num">' + usd(r.implied) + '</span></td>' +
        '<td class="num">' + usd(r.tvl) + '</td>' +
        '<td class="num ' + gc + '">' + g + '</td>' +
        '<td class="num">' + ageFmt(r.age) + '</td>' +
        '<td class="num">\u00d7' + r.mult.toFixed(3) + '</td>' +
        '<td><span class="sub">records no token</span></td></tr>';
    }).join('');
    // Bar widths via CSSOM (CSP refuses inline style attributes).
    tb.querySelectorAll('.bar i').forEach(function (b, i) { b.style.width = Math.max(3, Math.round(list[i].implied / maxImplied * 100)) + '%'; });
    $('count').textContent = list.length + ' rows shown';
  }
  function renderLive() {
    $('live-body').innerHTML = D.live.map(function (a) {
      var g = a[5] === null ? 'n/a' : pct(a[5]);
      var gc = a[5] === null ? '' : a[5] >= 0 ? 'pos' : 'neg';
      return '<tr><td class="num">live</td><td><div class="name"><b>' + esc(a[1]) + '</b><span class="sub">' + esc(a[2]) + ' \u00b7 ' + esc(a[3] || 'an unnamed chain') + '</span></div></td>' +
        '<td class="num">' + usd(a[4]) + '</td><td class="num ' + gc + '">' + g + '</td><td class="num">' + usd(a[6]) + '</td><td><span class="sub">already trades</span></td></tr>';
    }).join('');
    $('count').textContent = D.live.length + ' live-token protocols';
  }
  function renderStatic() {
    $('meta-asof').textContent = 'Snapshot ' + D.as_of;
    $('meta-model').textContent = 'model ' + D.model_version;
    $('lede-h1').textContent = D.watchlist_size + ' watchlist protocols, ranked by implied value';
    $('facts').innerHTML =
      '<div><dt>Watchlist covered</dt><dd>' + D.watchlist_size + ' / ' + D.watchlist_size + '</dd></div>' +
      '<div><dt>Pre-token rows scored</dt><dd>' + D.board_size + '</dd></div>' +
      '<div><dt>Early rows off the watchlist</dt><dd>' + D.early_size + '</dd></div>' +
      '<div><dt>Live-token protocols set aside</dt><dd>' + D.live_size + '</dd></div>';
    var sel = $('category');
    D.cats.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      if (c === state.cat) o.selected = true;
      sel.appendChild(o);
    });
    $('formula').textContent = 'implied = round( tvl_usd \u00d7 cat_multiple(category) \u00d7 (1 + clamp(change_7d, ' + M.growth_floor + ', ' + M.growth_cap + ') / 100 \u00d7 ' + M.growth_weight + ') \u00d7 (' + M.maturity_floor + ' + min(age_days, ' + M.maturity_days + ') / ' + M.maturity_days + ' \u00d7 ' + M.maturity_range + ') )';
    $('comp-body').innerHTML = D.comparables.map(function (c) {
      var fb = c[1] < 5 && c[0].indexOf('Global') !== 0 ? ' — fallback, n too small' : '';
      return '<tr><td>' + esc(c[0]) + '</td><td class="num">' + c[1] + '</td><td class="num">' + c[2].toFixed(4) + '</td><td class="num">' + (c[4] == null ? '—' : c[4].toFixed(4)) + '</td><td class="num">' + (c[5] == null ? '—' : c[5].toFixed(4)) + '</td><td class="num">' + c[3].toFixed(4) + fb + '</td></tr>';
    }).join('');
    $('model-notes').textContent = D.fallback_rows + ' of ' + D.board_size + ' rows use the global median ' + M.global_median.toFixed(4) + ' because their category has fewer than 5 token-bearing comparables; ' + D.category_rows + ' rows use their own category median. Category multiples are medians of mcap/TVL over token-bearing protocols with mcap over 0 — a recorded mcap of 0 is missing data, not a zero value.';
    $('ex-summary').textContent = D.excluded_size + ' pre-token protocols are not ranked as launch candidates — wrapped, staked or bridged products of tokens that already trade. ' + D.excluded_big + ' of them hold TVL at or above the $50M floor. Each is listed with the field that left it out, not deleted quietly.';
    $('excluded-list').innerHTML = D.excluded.map(function (e) {
      return '<li><b>' + esc(e[1]) + '</b> — ' + esc(e[2]) + '</li>';
    }).join('');
  }
  function renderTabs() {
    $('tab-pre').setAttribute('aria-pressed', state.tab === 'pre' ? 'true' : 'false');
    $('tab-live').setAttribute('aria-pressed', state.tab === 'live' ? 'true' : 'false');
    $('board-panel').hidden = state.tab !== 'pre';
    $('live-panel').hidden = state.tab !== 'live';
    $('model-panel').hidden = state.tab !== 'pre';
    $('excluded-panel').hidden = state.tab !== 'pre';
    if (state.tab === 'pre') renderBoard(); else renderLive();
  }
  function render() { renderTabs(); }

  // ---- detail drawer
  var dlg = $('detail');
  function openDetail(slug) {
    var r = D.rows.map(rowOf).filter(function (x) { return x.slug === slug; })[0];
    if (!r) return;
    state.sel = slug;
    writeHash();
    var again = impliedOf(r);
    var comp = compByCat[r.cat];
    var steps = farmSteps(r);
    var notes = [1, 2, 4, 8, 16, 32, 64, 128, 256].filter(function (b) { return (r.bits & b) !== 0; })
      .map(function (b) { return '<p class="flag-note"><b>\u2691 Note.</b> ' + esc(FLAG_TEXT[b]) + '</p>'; }).join('');
    if (r.cat === 'Dexs' && r.chain === 'Bittensor' && (r.bits & 256)) {
      notes += '<p class="flag-note"><b>\u2691 Note.</b> This venue runs on a chain whose native asset may already trade; that is context, not a discount.</p>';
    }
    dlg.innerHTML =
      '<div class="detail-head"><div><span class="brand-name">Rank ' + r.rank + ' of ' + D.board_size + '</span>' +
      '<h2 id="detail-title">' + esc(r.name) + '</h2>' +
      '<p class="sub">' + esc(r.cat) + ' \u00b7 ' + esc(r.chain || 'an unnamed chain') + '</p>' +
      '<p>' + badge(r) + '<span class="sub">records no token</span></p></div>' +
      '<button class="button" type="button" id="detail-close" aria-label="Close details">Close</button></div>' +
      '<section><h3>Implied value</h3><div class="big">' + usd(r.implied) + '</div>' +
      '<div class="equation">' +
      '<div><span>TVL</span><b class="num">' + usd(r.tvl) + '</b></div>' +
      '<div><span>Category multiple \u00d7' + r.mult.toFixed(4) + ' (' + (comp && comp[1] >= 5 ? 'category, n=' + comp[1] + ' comparables' : 'global fallback; category n=' + (comp ? comp[1] : 0) + ')') + '</span><b class="num">\u00d7' + r.mult.toFixed(4) + '</b></div>' +
      '<div><span>Seven-day growth</span><b class="num">' + pct(r.chg) + '</b></div>' +
      '<div><span>Growth multiplier</span><b class="num">\u00d7' + r.gmult.toFixed(4) + '</b></div>' +
      '<div><span>Age with no token</span><b class="num">' + ageFmt(r.age) + '</b></div>' +
      '<div><span>Maturity multiplier</span><b class="num">\u00d7' + r.mmult.toFixed(4) + '</b></div>' +
      '<div><span>Implied value</span><b class="num">' + usd(r.implied) + '</b></div></div>' +
      '<p class="sub">Model ' + D.model_version + ': the same function scores every protocol. The page recomputes this row as ' + usd(again) + (again === r.implied ? ', the same number board.json carries.' : ', which differs from the board: the data would be stale.') + ' This is an estimate, not a price.</p></section>' +
      (comp ? '<section><h3>Comparables — ' + esc(r.cat) + '</h3><p class="sub">Median mcap/TVL ' + comp[2].toFixed(4) + ' over ' + comp[1] + ' token-bearing protocols' + (comp[1] < 5 ? '; too few, so the global median ' + M.global_median.toFixed(4) + ' is used instead.' : '.') + (comp[4] != null ? ' p25 ' + comp[4].toFixed(4) + ', p75 ' + comp[5].toFixed(4) + '.' : '') + '</p></section>' : '') +
      '<section><h3>Farm plan</h3><ol class="steps">' + steps.map(function (s) {
        var at = s.indexOf(' Cost: ');
        return '<li><b>' + esc(at >= 0 ? s.slice(0, at) : s) + '</b><span class="cost">' + esc(at >= 0 ? s.slice(at + 1) : '') + '</span></li>';
      }).join('') + '</ol></section>' + notes;
    $('detail-close').addEventListener('click', function () { dlg.close(); });
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    else dlg.setAttribute('open', '');
  }
  dlg.addEventListener('close', function () { state.sel = null; writeHash(); renderBoard(); });

  // ---- wire controls
  readHash();
  var q = $('q'), cat = $('category'), ff = $('flagfilter');
  q.value = state.q;
  if (state.cat !== 'all') cat.value = state.cat;
  ff.value = state.flag;
  $('wlonly').checked = state.wl;
  $('preonly').checked = state.preOnly;
  // One delegated listener on #board-body replaces ~394 per-row listeners;
  // the row comes from event.target.closest('tr'), via its data-slug.
  var tb = $('board-body');
  tb.addEventListener('click', function (e) {
    var tr = e.target && e.target.closest ? e.target.closest('tr') : null;
    if (tr) openDetail(tr.getAttribute('data-slug'));
  });
  tb.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var tr = e.target && e.target.closest ? e.target.closest('tr') : null;
    if (tr) { e.preventDefault(); openDetail(tr.getAttribute('data-slug')); }
  });
  var qTimer = null;
  q.addEventListener('input', function () {
    if (qTimer) clearTimeout(qTimer);
    qTimer = setTimeout(function () { state.q = q.value; writeHash(); renderBoard(); }, 130);
  });
  cat.addEventListener('change', function () { state.cat = cat.value; writeHash(); renderBoard(); });
  ff.addEventListener('change', function () { state.flag = ff.value; writeHash(); renderBoard(); });
  $('wlonly').addEventListener('change', function (e) { state.wl = e.target.checked; writeHash(); renderBoard(); });
  $('preonly').addEventListener('change', function (e) {
    state.preOnly = e.target.checked;
    state.tab = state.preOnly ? 'pre' : 'live';
    render();
  });
  $('tab-pre').addEventListener('click', function () { state.tab = 'pre'; state.preOnly = true; $('preonly').checked = true; render(); });
  $('tab-live').addEventListener('click', function () { state.tab = 'live'; state.preOnly = false; $('preonly').checked = false; render(); });
  $('clear-filters').addEventListener('click', function () {
    state.q = ''; state.cat = 'all'; state.flag = 'all'; state.wl = false;
    q.value = ''; cat.value = 'all'; ff.value = 'all'; $('wlonly').checked = false;
    writeHash(); renderBoard();
  });
  Array.prototype.forEach.call(document.querySelectorAll('#board-table th button'), function (b) {
    b.addEventListener('click', function () {
      var k = b.getAttribute('data-sort');
      if (state.sort === k) state.dir = -state.dir;
      else { state.sort = k; state.dir = k === 'name' ? 1 : -1; }
      document.querySelectorAll('#board-table th').forEach(function (th) { th.removeAttribute('aria-sort'); });
      b.parentElement.setAttribute('aria-sort', state.dir < 0 ? 'descending' : 'ascending');
      renderBoard();
    });
  });
  renderStatic();
  render();
  if (state.sel) openDetail(state.sel);
})();
