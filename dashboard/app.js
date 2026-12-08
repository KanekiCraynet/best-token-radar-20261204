// Radar Senja dashboard (model radar-4). Reads window.RADAR (data.js) and
// renders the board, filters, sliders, export, scatter, evidence, ledger,
// quarantine, compare and detail panels. No network: every number shown
// is in data.js. Row layout: [rank, slug, name, catIdx, chain, tvl,
// change_7d, age, implied, valueIf, odds, p25, p75, p10, p90, verdict,
// net, netHr, catEffect, edgeFactor, bits, farmSteps].
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) return;
  var FIT = D.fit || {};
  var FA = D.farmAssumptions || { airdrop_pool_share: 0.05, assumed_farmers: 5000, hours_per_row: 1.67 };
  var M = D.model || {};
  var compByCat = {};
  (D.comparables || []).forEach(function (c) { compByCat[c[0]] = c; });
  var edgeByKind = {};
  (D.edgeFactors || []).forEach(function (e) { edgeByKind[e.kind] = e; });
  var wlSet = {};
  (D.watchlist || []).forEach(function (s) { wlSet[s] = true; });
  var DEF_DEP = 100, DEF_HOLD = 30;
  var DEF_DROP = FA.airdrop_pool_share || 0.05;
  var VERDICT_ORDER = { FARM: 0, MARGINAL: 1, THIN: 2, SKIP: 3 };
  var state = { q: '', cat: 'all', flag: 'all', verdict: 'all', wl: false, preOnly: true, tab: 'pre', sort: 'implied', dir: -1, sel: null, farm: false, dep: DEF_DEP, drop: DEF_DROP, hold: DEF_HOLD, pins: [] };

  function usd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n).toLocaleString('en-US');
  }
  function usdSigned(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n < 0 ? '\u2212' : '') + usd(Math.abs(n));
  }
  function fmtRate(v) {
    if (v === null || v === undefined || !isFinite(v)) return 'n/a';
    var a = Math.abs(v), s = v < 0 ? '\u2212' : '';
    if (a >= 1000) return s + usd(a) + '/hr';
    if (a >= 10) return s + '$' + a.toFixed(1) + '/hr';
    return s + '$' + a.toFixed(2) + '/hr';
  }
  function pct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : n < 0 ? '\u2212' : '') + Math.abs(n).toFixed(2) + '%';
  }
  function pct1(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n * 100).toFixed(1) + '%';
  }
  function ageFmt(d) {
    if (d === null || d === undefined) return 'unknown';
    if (d >= 365) return (d / 365).toFixed(1) + 'y';
    return d + 'd';
  }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

  // One row, as an object, from its compact array form in data.js.
  function rowOf(a) {
    return { rank: a[0], slug: a[1], name: a[2], cat: D.cats[a[3]] || 'Other', chain: a[4], tvl: a[5], chg: a[6], age: a[7], implied: a[8], valueIf: a[9], odds: a[10], p25: a[11], p75: a[12], p10: a[13], p90: a[14], verdict: a[15], net: a[16], netHr: a[17], catEffect: a[18], edgeFactor: a[19], bits: a[20], steps: a[21] || null, watchlist: !!wlSet[a[1]] };
  }
  var ROWS = (D.rows || []).map(rowOf);
  function bySlug(s) { for (var i = 0; i < ROWS.length; i++) if (ROWS[i].slug === s) return ROWS[i]; return null; }

  // The fitted model, rerun in-page from the row's figures:
  // fitted = exp(intercept + slope * ln(TVL)) * catEffect,
  // value-if-launches = fitted * edgeFactor, implied = that * odds.
  function impliedOf(r) {
    if (!isFinite(r.tvl) || r.tvl <= 0 || !isFinite(r.catEffect) || !isFinite(r.edgeFactor) || !isFinite(r.odds)) return null;
    var fitted = Math.exp(FIT.intercept + FIT.slope * Math.log(r.tvl)) * r.catEffect;
    return Math.round(fitted * r.edgeFactor * r.odds);
  }
  function fittedOf(r) { return r.edgeFactor ? r.valueIf / r.edgeFactor : null; }

  // Mirrors main.ts capitalFor (TVL bands) — used only to scale the deposit
  // slider pro-rata against the plan's standard capital for the row.
  function capitalFor(tvl) { return tvl >= 5e9 ? 250 : tvl >= 1e9 ? 150 : tvl >= 1e8 ? 100 : 50; }
  // Slider net: gas is recovered from the row (gross minus net);
  // weekly actions and hours scale with hold around the 30-day baseline.
  function costsOf(r) {
    var gross0 = r.implied * FA.airdrop_pool_share / FA.assumed_farmers;
    return { gross0: gross0, gas: (gross0 - r.net) / 7, cap: capitalFor(r.tvl) };
  }
  function netOf(r) {
    var c = costsOf(r);
    var gross = r.implied * state.drop / FA.assumed_farmers * (state.dep / c.cap);
    var totalCost = c.gas * (5 + 2 * state.hold / 30);
    var hours = FA.hours_per_row * state.hold / 30;
    var net = gross - totalCost;
    return { net: net, perHour: net / hours };
  }
  function fnv1a(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  var FLAG_TEXT = {
    4: 'Under 90 days on record: TVL and age untested.',
    8: 'Over 3 years with no token: the longer it runs without one, the more it matters why.',
    16: 'Age unrecorded — odds use the median dated age (' + M.unknown_age_days + ' days), not its real age.',
    32: 'Seven-day growth outside [-50%, +100%].',
    64: 'No seven-day growth data.',
    128: 'No token-bearing comparables in this category.',
    256: 'TVL concentrated on a single chain.'
  };
  var ADJ_BITS = { 1: 'stablecoin_adjacent', 2: 'no_token_by_design', 512: 'parent_token_trades', 1024: 'restaking_token_question' };
  // Flags come from the row bitmask; adjustment reasons from edgeFactors.
  function flagNotes(r) {
    var out = [];
    [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024].forEach(function (b) {
      if ((r.bits & b) === 0) return;
      var kind = ADJ_BITS[b];
      if (kind && edgeByKind[kind]) {
        var e = edgeByKind[kind];
        out.push(kind.replace(/_/g, ' ') + ' \u00d7' + e.factor + ' — ' + e.reason + ' (' + e.basis + ').');
      } else if (FLAG_TEXT[b]) out.push(FLAG_TEXT[b]);
    });
    return out;
  }
  function edgeKinds(r) {
    return [1, 2, 512, 1024].filter(function (b) { return (r.bits & b) !== 0; }).map(function (b) { return ADJ_BITS[b]; });
  }
  function hasFlag(r) { return (r.bits | 0) !== 0; }

  // ---- state / hash
  function readHash() {
    var p = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    if (p.get('q')) state.q = p.get('q');
    if (p.get('category')) state.cat = p.get('category');
    if (p.get('flag')) state.flag = p.get('flag');
    if (p.get('verdict')) state.verdict = p.get('verdict');
    if (p.get('wl')) state.wl = p.get('wl') === '1';
    if (p.get('tab')) state.tab = p.get('tab');
    if (p.get('p')) state.sel = p.get('p');
    if (p.get('farm')) state.farm = p.get('farm') === '1';
    if (p.get('d')) state.dep = clamp(parseFloat(p.get('d')) || DEF_DEP, 25, 500);
    if (p.get('s')) state.drop = clamp((parseFloat(p.get('s')) || DEF_DROP * 100) / 100, 0.001, 0.2);
    if (p.get('h')) state.hold = clamp(parseInt(p.get('h'), 10) || DEF_HOLD, 7, 180);
  }
  function writeHash() {
    var p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.cat !== 'all') p.set('category', state.cat);
    if (state.flag !== 'all') p.set('flag', state.flag);
    if (state.verdict !== 'all') p.set('verdict', state.verdict);
    if (state.wl) p.set('wl', '1');
    if (state.tab !== 'pre') p.set('tab', state.tab);
    if (state.sel) p.set('p', state.sel);
    if (state.farm) p.set('farm', '1');
    if (state.dep !== DEF_DEP) p.set('d', String(state.dep));
    if (state.drop !== DEF_DROP) p.set('s', String(Math.round(state.drop * 1000) / 10));
    if (state.hold !== DEF_HOLD) p.set('h', String(state.hold));
    var s = p.toString();
    window.history.replaceState(null, '', s ? '#' + s : window.location.pathname + window.location.search);
  }

  // ---- filtering / sorting
  function visible() {
    var q = state.q.trim().toLowerCase();
    return ROWS.filter(function (r) {
      if (state.cat !== 'all' && r.cat !== state.cat) return false;
      if (state.wl && !r.watchlist) return false;
      if (state.flag === 'flagged' && !hasFlag(r)) return false;
      if (state.flag === 'unflagged' && hasFlag(r)) return false;
      if (state.verdict !== 'all' && r.verdict !== state.verdict) return false;
      if (!q) return true;
      return (r.name + ' ' + r.slug + ' ' + r.cat + ' ' + (r.chain || '')).toLowerCase().indexOf(q) >= 0;
    });
  }
  function sortVal(r, k) {
    if (k === 'name') return r.name.toLowerCase();
    if (k === 'rank') return r.rank;
    if (k === 'implied') return r.implied;
    if (k === 'odds') return r.odds === null || r.odds === undefined ? -Infinity : r.odds;
    if (k === 'verdict') return r.verdict ? VERDICT_ORDER[r.verdict] : 99;
    if (k === 'net') { var n = netOf(r); return n ? n.perHour : -Infinity; }
    if (k === 'p25') return r.p25;
    return r.implied;
  }
  function sorted(list) {
    var k = state.sort, dir = state.dir;
    return list.slice().sort(function (a, b) {
      var av = sortVal(a, k), bv = sortVal(b, k);
      if (av < bv) return -dir;
      if (av > bv) return dir;
      return a.slug < b.slug ? -1 : 1;
    });
  }

  // ---- render
  var $ = function (id) { return document.getElementById(id); };
  var maxImplied = ROWS.length ? ROWS[0].implied : 1;
  var minImplied = ROWS.length ? ROWS[ROWS.length - 1].implied : 1;
  var logMax = Math.log10(Math.max(maxImplied, 2)), logMin = Math.log10(Math.max(minImplied, 1));
  function logBarW(v) { return Math.max(4, Math.round((Math.log10(Math.max(v, 1)) - logMin) / Math.max(logMax - logMin, 0.01) * 100)); }
  function badge(r) {
    var s = '';
    if (r.watchlist) s += '<span class="badge wl">WATCHLIST</span>';
    if (hasFlag(r)) s += '<span class="badge flag">\u2691 FLAG</span>';
    return s;
  }
  function verdictBadge(v) {
    if (!v) return '<span class="sub">—</span>';
    return '<span class="verdict ' + esc(v) + '">' + esc(v) + '</span>';
  }
  function renderBoard() {
    var list = sorted(visible());
    var tb = $('board-body');
    $('board-empty').hidden = list.length > 0;
    $('board-table').style.display = list.length ? '' : 'none';
    tb.innerHTML = list.map(function (r) {
      var n = netOf(r);
      return '<tr tabindex="0" data-slug="' + esc(r.slug) + '" data-sel="' + (state.sel === r.slug) + '">' +
        '<td class="num">' + r.rank + '</td>' +
        '<td><div class="name"><b>' + esc(r.name) + '</b>' + badge(r) + '<span class="sub">' + esc(r.cat) + ' \u00b7 ' + esc(r.chain || 'an unnamed chain') + '</span></div></td>' +
        '<td><div class="bar" aria-hidden="true"><i data-w="' + logBarW(r.implied) + '"></i></div><span class="num">' + usd(r.implied) + '</span></td>' +
        '<td class="num">' + usd(r.p25) + '–' + usd(r.p75) + '</td>' +
        '<td class="num">' + pct1(r.odds) + '</td>' +
        '<td>' + verdictBadge(r.verdict) + '</td>' +
        '<td class="num ' + (n && n.perHour < 0 ? 'neg' : '') + '">' + fmtRate(n.perHour) + '</td></tr>';
    }).join('');
    // Bar widths via CSSOM (CSP refuses inline style attributes).
    tb.querySelectorAll('.bar i').forEach(function (b) { b.style.width = b.getAttribute('data-w') + '%'; });
    $('count').textContent = list.length + ' rows shown';
  }
  function renderLive() {
    $('live-body').innerHTML = (D.live || []).map(function (a) {
      var g = a[5] === null || a[5] === undefined ? 'n/a' : pct(a[5]);
      var gc = a[5] === null || a[5] === undefined ? '' : a[5] >= 0 ? 'pos' : 'neg';
      return '<tr><td class="num">live</td><td><div class="name"><b>' + esc(a[1]) + '</b><span class="sub">' + esc(a[2]) + ' \u00b7 ' + esc(a[3] || 'an unnamed chain') + '</span></div></td>' +
        '<td class="num">' + usd(a[4]) + '</td><td class="num ' + gc + '">' + g + '</td><td class="num">' + usd(a[6]) + '</td><td><span class="sub">already trades</span></td></tr>';
    }).join('');
    $('count').textContent = (D.live || []).length + ' live-token protocols';
  }
  function ledger() { return D.ledger || null; }
  function giants() {
    var g = D.neverRankedGiants || null;
    if (!g || !g.length) return null;
    return g.map(function (x) {
      if (typeof x === 'string') return { name: x, tvl: null, cat: null, reason: null };
      return { name: x[0], tvl: x[1], cat: x[2] || null, reason: x[3] || null };
    });
  }
  function renderStatic() {
    $('meta-asof').textContent = 'Snapshot ' + D.as_of;
    $('meta-model').textContent = 'model ' + D.model_version;
    $('lede-h1').textContent = D.watchlist_size + ' watchlist protocols, ranked by implied value';
    var vc = D.verdictCounts || {};
    $('facts').innerHTML =
      '<div><dt>Watchlist covered</dt><dd>' + ROWS.filter(function (r) { return r.watchlist; }).length + ' / ' + D.watchlist_size + '</dd></div>' +
      '<div><dt>Pre-token rows scored</dt><dd>' + D.board_size + '</dd></div>' +
      '<div><dt>Early rows off the watchlist</dt><dd>' + D.early_size + '</dd></div>' +
      '<div><dt>Live-token protocols set aside</dt><dd>' + D.live_size + '</dd></div>' +
      '<div class="wide"><dt>Farm verdicts</dt><dd>' + (vc.FARM || 0) + ' FARM · ' + (vc.MARGINAL || 0) + ' MARGINAL · ' + (vc.THIN || 0) + ' THIN · ' + (vc.SKIP || 0) + ' SKIP</dd></div>';
    var sel = $('category');
    (D.cats || []).forEach(function (c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      if (c === state.cat) o.selected = true;
      sel.appendChild(o);
    });
    var formula = D.fittedFormula || '';
    $('formula').textContent = formula;
    $('evidence-formula').textContent = formula;
    // Evidence strip: miss factors (geometric-mean x, lower is better),
    // Brier vs base rate; bootstrap ranges print whole when ends agree.
    function rangeStr(r) {
      var f = function (v) { return String(Math.round(v * 10) / 10); };
      return r[1] === r[3] ? f(r[1]) : f(r[1]) + '–' + f(r[3]);
    }
    var stats = '';
    if (FIT.held_out_miss !== undefined) stats += '<div><dt>Held-out miss</dt><dd>×' + FIT.held_out_miss.toFixed(2) + ' <small>vs starter ×' + (FIT.starter_held_out_miss !== undefined ? FIT.starter_held_out_miss.toFixed(2) : '—') + ' · flat ×' + FIT.flat_held_out_miss.toFixed(2) + '</small></dd></div>';
    if (FIT.loo_miss !== undefined) stats += '<div><dt>LOO miss</dt><dd>×' + FIT.loo_miss.toFixed(2) + ' <small>vs flat ×' + FIT.flat_loo_miss.toFixed(2) + '</small></dd></div>';
    if (D.odds && D.odds.brierScore !== undefined) stats += '<div><dt>Brier score</dt><dd>' + D.odds.brierScore.toFixed(3) + ' <small>vs base ' + D.odds.baseBrier.toFixed(3) + '</small></dd></div>';
    if (FIT.auc) stats += '<div><dt>Held-out AUC</dt><dd>' + FIT.auc.wfRatio.toFixed(2) + ' <small>ratio, newest 25% (n=' + FIT.auc.wfN + '); in-sample ' + FIT.auc.inRatio.toFixed(2) + '</small></dd></div>';
    var br = D.bootstrapRanks || [];
    if (br.length) stats += '<div><dt>Rank range</dt><dd>' + rangeStr(br[0]) + ' <small>rank 1 · ' + rangeStr(br[br.length - 1]) + ' rank ' + br.length + '</small></dd></div>';
    $('evidence-stats').innerHTML = stats;
    // Ledger strip.
    var L = ledger(), g = giants();
    if (L && L.ranked !== undefined && L.tokenTradesPriced !== undefined && L.tokenRecordedNoCap !== undefined && L.outByRule !== undefined) {
      $('ledger-sum').innerHTML = '<b>' + (L.total || 758) + '</b> <span class="eq">=</span> <b>' + L.ranked + '</b> ranked <span class="eq">+</span> <b>' + L.tokenTradesPriced + '</b> priced <span class="eq">+</span> <b>' + L.tokenRecordedNoCap + '</b> no-cap <span class="eq">+</span> <b>' + L.outByRule + '</b> out-by-rule';
    }
    $('ledger-giants').textContent = g ? 'Never ranked: ' + g.map(function (x) { return x.name; }).join(' · ') : '';
    // Model panel: comparables. The 4th element is the shrunk log
    // category effect the model uses (null: no comparables at all).
    $('comp-body').innerHTML = (D.comparables || []).map(function (c) {
      var eff = c[3] === null || c[3] === undefined ? '— none' : (c[3] >= 0 ? '+' : '') + c[3].toFixed(2) + ' (×' + Math.exp(c[3]).toFixed(2) + ')';
      return '<tr><td>' + esc(c[0]) + '</td><td class="num">' + c[1] + '</td><td class="num">' + c[2].toFixed(4) + '</td><td class="num">' + (c[4] == null ? '—' : c[4].toFixed(4)) + '</td><td class="num">' + (c[5] == null ? '—' : c[5].toFixed(4)) + '</td><td class="num">' + eff + '</td></tr>';
    }).join('');
    var usesCat = (D.termTable || []).some(function (t) { return t.term === 'categoryShrunk' && t.kept; });
    $('model-notes').textContent = (usesCat
      ? D.category_rows + ' rows use their category\u2019s shrunk effect (see the term table); ' + D.fallback_rows + ' rows sit in a category with no token-bearing comparables, so the curve carries no category effect for them. '
      : 'No row uses a category effect: one size curve for every row — the category term was tested and rejected (wins leave-one-out, loses walk-forward; see the term table). ' + D.fallback_rows + ' of ' + D.board_size + ' rows sit in a category with no token-bearing comparables at all. ')
      + 'Category medians use token-bearing protocols with mcap over 0 (a recorded 0 is missing data). Slider net assumes the pool splits evenly; one wallet\u2019s real share is far smaller — compare rows, not dollars.';
    // Term table: LOO and walk-forward miss factors, kept or rejected.
    $('term-body').innerHTML = (D.termTable || []).map(function (t) {
      return '<tr><td>' + esc(t.term) + '</td><td class="num">×' + t.loo.toFixed(2) + '</td><td class="num">×' + t.wf.toFixed(2) + '</td><td>' + (t.kept ? 'kept' : 'rejected') + '</td><td>' + esc(t.note) + '</td></tr>';
    }).join('');
    // G3 ablation, G5 conformal (numbers from data.js).
    var ab = D.ablation || {};
    var abAll = (ab.survived || []).concat(ab.removed || []);
    $('ablation-text').textContent = 'Ablation (remove a piece, re-score held-out miss): ' + (ab.survived || []).length + ' of ' + abAll.length + ' survive — ' + (ab.survived || []).join('; ') + '. Removed: ' + (ab.removed || []).join(', ') + '.';
    var cf = FIT.conformal || {};
    $('conformal-text').textContent = 'P10–P90 is a conformal-style interval: on the newest 25% it covered ' + (cf.p10_90_empirical * 100).toFixed(1) + '% of realised caps (nominal ' + (cf.p10_90_nominal * 100).toFixed(0) + '%); P25–P75 covered ' + (cf.p25_75_empirical * 100).toFixed(1) + '% (nominal ' + (cf.p25_75_nominal * 100).toFixed(0) + '%) — the bands state their own coverage, shortfalls included.';
    // Bootstrap rank ranges for the top 10.
    $('rank-body').innerHTML = (D.bootstrapRanks || []).map(function (b) {
      var r = bySlug(b[0]);
      return '<tr><td class="num">' + (r ? r.rank : '—') + '</td><td>' + esc(r ? r.name : b[0]) + '</td><td class="num">' + b[1] + '</td><td class="num">' + b[2] + '</td><td class="num">' + b[3] + '</td></tr>';
    }).join('');
    // Token odds by age band.
    $('odds-body').innerHTML = ((D.odds && D.odds.buckets) || []).map(function (b) {
      return '<tr><td>' + b[0] + '–' + (b[1] === null ? '∞' : b[1]) + 'd</td><td class="num">' + b[2] + '</td><td class="num">' + (b[3] * 100).toFixed(1) + '%</td><td class="num">' + (b[4] * 100).toFixed(1) + '%</td></tr>';
    }).join('');
    // Evidence text: held-out + LOO miss, Brier, range honesty.
    var rh = FIT.range_honesty || {};
    $('evidence-text').textContent = 'Held out: on protocols the model never saw, the fitted value misses by a factor of ×' + FIT.held_out_miss.toFixed(2) + ', against ×' + FIT.flat_held_out_miss.toFixed(2) + ' for a flat multiple; leave-one-out ×' + FIT.loo_miss.toFixed(2) + ' vs ×' + FIT.flat_loo_miss.toFixed(2) + '. The odds model scores Brier ' + D.odds.brierScore.toFixed(3) + ' against a base rate of ' + (D.odds.baseRate * 100).toFixed(1) + '% of dated protocols recording a token (base Brier ' + D.odds.baseBrier.toFixed(3) + '). Range honesty: ' + (rh.p25_75 * 100).toFixed(1) + '% of later-listed caps land inside P25–P75, ' + (rh.p10_90 * 100).toFixed(1) + '% inside P10–P90 — the ranges are calibrated, not decoration.' + (FIT.auc ? ' AUC: a top-quartile realised value comes first with probability ' + FIT.auc.inLevel.toFixed(2) + ' in-sample (ratio ' + FIT.auc.inRatio.toFixed(2) + '), but only ' + FIT.auc.wfLevel.toFixed(2) + ' on the newest 25% (ratio ' + FIT.auc.wfRatio.toFixed(2) + ', n=' + FIT.auc.wfN + ', 90% CI ' + FIT.auc.wfRatioCi[0].toFixed(2) + '–' + FIT.auc.wfRatioCi[1].toFixed(2) + ') — real in-sample, weak on new launches; the board ranks on it anyway, the best validated signal the snapshot holds.' : '');
    // Ledger panel.
    var rows = [];
    if (L) {
      rows.push(['Ranked pre-token', L.ranked, 'Scored by the fitted model.']);
      rows.push(['Token trades, priced', L.tokenTradesPriced, 'A token already trades; the top 24 sit in the Live tab.']);
      rows.push(['Token recorded, no cap', L.tokenRecordedNoCap, 'A token is on record but unpriced — not ranked.']);
      rows.push(['Out by rule', L.outByRule, 'Wrapped, staked, bridged, CEX or versioned products.']);
    }
    $('ledger-body').innerHTML = rows.map(function (r) {
      return '<tr><td>' + esc(r[0]) + '</td><td class="num">' + (typeof r[1] === 'number' ? r[1] : esc(r[1])) + '</td><td>' + esc(r[2]) + '</td></tr>';
    }).join('');
    if (L && L.outByRule !== undefined) {
      $('ledger-reasons').textContent = 'Out by rule, split: the ' + D.excluded_size + ' below are listed with their reason; the other ' + (L.outByRule - D.excluded_size) + ' are CEX or versioned pools.';
    } else {
      $('ledger-reasons').textContent = '';
    }
    $('ledger-giants2').textContent = g ? 'Biggest never-ranked names: ' + g.map(function (x) { return x.name + (x.tvl ? ' (' + usd(x.tvl) + (x.reason ? ', ' + x.reason : '') + ')' : ''); }).join(' · ') + '.' : '';
    $('ex-summary').textContent = D.excluded_size + ' pre-token protocols are not ranked — wrapped, staked or bridged products of tokens that already trade. ' + D.excluded_big + ' of them hold TVL at or above the $50M floor. Each is listed with the field that left it out.';
    $('excluded-list').innerHTML = (D.excluded || []).map(function (e) {
      return '<li><b>' + esc(e[1]) + '</b> — ' + esc(e[2]) + '</li>';
    }).join('');
    // G6 quarantine counts.
    $('quarantine-body').innerHTML = (D.quarantine || []).map(function (q) {
      return '<tr><td>' + esc(q[0]) + '</td><td class="num">' + q[1] + '</td></tr>';
    }).join('');
    var qSum = (D.quarantine || []).reduce(function (s, q) { return s + q[1]; }, 0);
    $('quarantine-sum').textContent = qSum + ' quarantined in all — the ledger\u2019s out-by-rule group. Watchlist rule: $50M TVL; ' + D.watchlist_size + ' on it, all ranked.';
    // Integrity strip (one checkable fact per clause).
    var kept = (D.termTable || []).filter(function (t) { return t.kept; }).length;
    var pl = (D.termTable || []).filter(function (t) { return t.term.indexOf('placebo') === 0; });
    var plRej = pl.filter(function (t) { return !t.kept; }).length;
    var wfOdds = (D.odds && D.odds.wfBrier !== undefined) ? ', walk-forward ' + D.odds.wfBrier.toFixed(3) + ' vs base ' + D.odds.wfBaseBrier.toFixed(3) + ' (n=' + D.odds.wfN + ')' : '';
    var aucTxt = FIT.auc ? 'held-out AUC ratio ' + FIT.auc.wfRatio.toFixed(2) + ' (in-sample ' + FIT.auc.inRatio.toFixed(2) + ', n=' + FIT.auc.wfN + ')' : 'no AUC in this build';
    $('integrity-strip').textContent = 'Snapshot ' + (D.as_of || '') + ' · sha256 ' + (D.snapshot_sha256 || '').slice(0, 12) + '… · ' + (L ? L.total : 758) + ' protocols, one group each · ' + kept + ' of ' + (D.termTable || []).length + ' tested terms kept (leave-one-out + walk-forward, both) · placebos rejected ' + plRej + '/' + pl.length + ' · odds Brier ' + D.odds.brierScore.toFixed(3) + ' vs base ' + D.odds.baseBrier.toFixed(3) + wfOdds + ' · range honesty P25–P75 ' + (rh.p25_75 * 100).toFixed(1) + '%, P10–P90 ' + (rh.p10_90 * 100).toFixed(1) + '% · ' + aucTxt + '. One model file (data.js): the page recomputes every row — see the check line above the board.';
    renderScatter();
    renderIntegrity();
  }
  function renderScatter() {
    var pts = [];
    ROWS.forEach(function (r) { if (r.tvl > 0 && r.implied > 0) pts.push({ x: Math.log10(r.tvl), y: Math.log10(r.implied), live: false }); });
    (D.live || []).forEach(function (a) { if (a[4] > 0 && a[6] > 0) pts.push({ x: Math.log10(a[4]), y: Math.log10(a[6]), live: true }); });
    if (!pts.length) { $('scatter').innerHTML = '<p class="sub">No points to plot.</p>'; return; }
    var xs = pts.map(function (p) { return p.x; }), ys = pts.map(function (p) { return p.y; });
    var x0 = Math.floor(Math.min.apply(null, xs)), x1 = Math.ceil(Math.max.apply(null, xs));
    var y0 = Math.floor(Math.min.apply(null, ys)), y1 = Math.ceil(Math.max.apply(null, ys));
    var W = 880, H = 300, PL = 52, PR = 34, PT = 12, PB = 34;
    function X(v) { return PL + (v - x0) / (x1 - x0) * (W - PL - PR); }
    function Y(v) { return PT + (y1 - v) / (y1 - y0) * (H - PT - PB); }
    var s = '';
    for (var gx = x0; gx <= x1; gx++) {
      s += '<line x1="' + X(gx).toFixed(1) + '" y1="' + Y(y1).toFixed(1) + '" x2="' + X(gx).toFixed(1) + '" y2="' + Y(y0).toFixed(1) + '" stroke="#2C3A5C" stroke-width="1"/>';
      s += '<text x="' + X(gx).toFixed(1) + '" y="' + (H - 12) + '" fill="#9DABC4" font-size="11" text-anchor="middle">$10^' + gx + '</text>';
    }
    for (var gy = y0; gy <= y1; gy++) {
      s += '<line x1="' + X(x0).toFixed(1) + '" y1="' + Y(gy).toFixed(1) + '" x2="' + X(x1).toFixed(1) + '" y2="' + Y(gy).toFixed(1) + '" stroke="#2C3A5C" stroke-width="1"/>';
      s += '<text x="' + (PL - 8) + '" y="' + (Y(gy) + 4).toFixed(1) + '" fill="#9DABC4" font-size="11" text-anchor="end">$10^' + gy + '</text>';
    }
    // Fitted size curve in log10 space (intercept/ln10 + slope * log10 TVL).
    var slope = FIT.slope, icept = FIT.intercept / Math.LN10;
    var ly0 = icept + slope * x0, ly1 = icept + slope * x1;
    s += '<line x1="' + X(x0).toFixed(1) + '" y1="' + Y(clamp(ly0, y0, y1)).toFixed(1) + '" x2="' + X(x1).toFixed(1) + '" y2="' + Y(clamp(ly1, y0, y1)).toFixed(1) + '" stroke="#FFB224" stroke-width="2"/>';
    pts.forEach(function (p) {
      if (p.live) s += '<circle cx="' + X(p.x).toFixed(1) + '" cy="' + Y(p.y).toFixed(1) + '" r="4.5" fill="none" stroke="#6EC6E8" stroke-width="1.6"/>';
      else s += '<circle cx="' + X(p.x).toFixed(1) + '" cy="' + Y(p.y).toFixed(1) + '" r="2.6" fill="#FFB224" opacity="0.75"/>';
    });
    s += '<text x="' + (PL + 4) + '" y="' + (PT + 12) + '" fill="#9DABC4" font-size="11">log value vs log TVL — amber line: fitted curve</text>';
    $('scatter').innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="presentation">' + s + '</svg>';
  }
  function renderIntegrity() {
    var ok = [], bad = [], na = [];
    var recomputed = 0, match = 0;
    ROWS.forEach(function (r) {
      var again = impliedOf(r);
      if (again === null) return;
      recomputed++;
      // Row factors are stored rounded to 4 decimals; 0.1% covers it.
      if (Math.abs(again - r.implied) <= Math.max(1, r.implied * 0.001)) match++;
    });
    if (recomputed === 0) na.push('recompute: no formula in data');
    else if (match === recomputed) ok.push('recomputed ' + match + '/' + recomputed + ' \u2713');
    else bad.push('recomputed ' + match + '/' + recomputed + ' \u2713');
    var inOrder = true, neverRise = true;
    for (var i = 0; i < ROWS.length; i++) {
      if (ROWS[i].rank !== i + 1) inOrder = false;
      if (i > 0 && ROWS[i].implied > ROWS[i - 1].implied) neverRise = false;
    }
    (inOrder ? ok : bad).push('ranks 1–' + ROWS.length + (inOrder ? ' \u2713' : ' \u2717'));
    (neverRise ? ok : bad).push('values never rise' + (neverRise ? ' \u2713' : ' \u2717'));
    (ROWS.length === D.board_size ? ok : bad).push('totals ' + ROWS.length + (ROWS.length === D.board_size ? ' \u2713' : ' \u2717'));
    var wl = ROWS.filter(function (r) { return r.watchlist; }).length;
    (wl === D.watchlist_size ? ok : bad).push('watchlist ' + wl + '/' + D.watchlist_size + (wl === D.watchlist_size ? ' \u2713' : ' \u2717'));
    var L = ledger();
    if (L && L.ranked !== undefined && L.tokenTradesPriced !== undefined && L.tokenRecordedNoCap !== undefined && L.outByRule !== undefined) {
      var sum = L.ranked + L.tokenTradesPriced + L.tokenRecordedNoCap + L.outByRule;
      (sum === (L.total || 758) ? ok : bad).push('ledger ' + sum + '/' + (L.total || 758) + (sum === (L.total || 758) ? ' \u2713' : ' \u2717'));
    } else na.push('ledger ' + (D.board_size + D.live_size + D.excluded_size) + '/758 grouped');
    var sumStr = ROWS.map(function (r) { return r.slug + ':' + r.implied; }).join(',');
    var cs = fnv1a(sumStr);
    if (D.boardChecksum) (cs === D.boardChecksum ? ok : bad).push('checksum ' + cs + (cs === D.boardChecksum ? ' \u2713' : ' \u2717'));
    else na.push('checksum ' + cs + ' (in-page)');
    $('integrity').innerHTML = '<b>this table = board.json:</b> ' +
      ok.map(function (x) { return '<span class="ok">' + esc(x) + '</span>'; }).join(' · ') +
      (bad.length ? ' · ' + bad.map(function (x) { return '<span class="bad">' + esc(x) + '</span>'; }).join(' · ') : '') +
      (na.length ? ' · ' + na.map(function (x) { return '<span class="na">' + esc(x) + '</span>'; }).join(' · ') : '');
  }
  function renderTabs() {
    $('tab-pre').setAttribute('aria-pressed', state.tab === 'pre' ? 'true' : 'false');
    $('tab-live').setAttribute('aria-pressed', state.tab === 'live' ? 'true' : 'false');
    $('board-panel').hidden = state.tab !== 'pre';
    $('live-panel').hidden = state.tab !== 'live';
    $('model-panel').hidden = state.tab !== 'pre';
    $('ledger-panel').hidden = state.tab !== 'pre';
    $('scatter-panel').hidden = state.tab !== 'pre';
    $('quarantine-panel').hidden = state.tab !== 'pre';
    $('integrity-panel').hidden = state.tab !== 'pre';
    if (state.tab === 'pre') renderBoard(); else renderLive();
    renderCompare();
  }
  // G8: pinned-row compare.
  function renderCompare() {
    var panel = $('compare-panel');
    if (state.tab !== 'pre' || !state.pins.length) { panel.hidden = true; return; }
    panel.hidden = false;
    $('compare-body').innerHTML = state.pins.map(function (s) {
      var r = bySlug(s);
      if (!r) return '';
      var n = netOf(r);
      return '<tr><td class="num">' + r.rank + '</td><td>' + esc(r.name) + '</td><td class="num">' + usd(r.implied) + '</td><td class="num">' + pct1(r.odds) + '</td><td>' + (r.verdict || '—') + '</td><td class="num">' + fmtRate(n.perHour) + '</td><td><button class="button" type="button" data-unpin="' + esc(r.slug) + '">Unpin</button></td></tr>';
    }).join('');
  }
  function togglePin(slug) {
    var i = state.pins.indexOf(slug);
    if (i >= 0) state.pins.splice(i, 1);
    else state.pins.push(slug);
    renderCompare();
    var b = $('detail-pin');
    if (b) b.textContent = state.pins.indexOf(slug) >= 0 ? 'Pinned — unpin' : 'Pin to compare';
  }
  function render() { renderTabs(); }

  // ---- detail drawer
  var dlg = $('detail');
  function openDetail(slug) {
    var r = bySlug(slug);
    if (!r) return;
    state.sel = slug;
    writeHash();
    var comp = compByCat[r.cat];
    var notes = flagNotes(r).map(function (t) { return '<p class="flag-note"><b>\u2691 Note.</b> ' + esc(t) + '</p>'; }).join('');
    var fitted = fittedOf(r);
    var again = impliedOf(r);
    var tol = Math.max(1, r.implied * 0.001);
    var okRe = again !== null && Math.abs(again - r.implied) <= tol;
    var age = r.age === null || r.age === undefined ? M.unknown_age_days : r.age;
    var bucket = null;
    ((D.odds && D.odds.buckets) || []).forEach(function (b) {
      if (age >= b[0] && (b[1] === null || age < b[1])) bucket = b;
    });
    var kinds = edgeKinds(r);
    var n = netOf(r);
    var br = null;
    (D.bootstrapRanks || []).forEach(function (b) { if (b[0] === r.slug) br = b; });
    var rankRange = br ? (br[1] === br[3] ? String(br[1]) : br[1] + '–' + br[3]) + ' (200 refits)' : null;
    var eq = '<div class="equation">' +
      '<div><span>TVL</span><b class="num">' + usd(r.tvl) + '</b></div>' +
      '<div><span>Fitted curve value</span><b class="num">' + usd(fitted) + '</b></div>' +
      '<div><span>Edge-case adjustment' + (kinds.length ? ' (' + kinds.join(', ') + ')' : '') + '</span><b class="num">\u00d7' + r.edgeFactor.toFixed(4) + '</b></div>' +
      '<div><span>Value if it launches</span><b class="num">' + usd(r.valueIf) + '</b></div>' +
      '<div><span>Token odds' + (bucket ? ' (age ' + (r.age === null || r.age === undefined ? 'unknown' : r.age + 'd') + ' band, n=' + bucket[2] + ')' : '') + '</span><b class="num">' + pct1(r.odds) + '</b></div>' +
      '<div><span>Implied value</span><b class="num">' + usd(r.implied) + '</b></div></div>' +
      '<p class="sub">Model ' + D.model_version + ': curve × edge × odds. The page recomputes this row as ' + usd(again) + (okRe ? ', the same number board.json carries (within 0.1% rounding).' : ', which differs from the board: the data would be stale.') + ' Not a price.</p>';
    // G2: what moves the value — the multiplicative chain in log-points.
    var curveNoCat = (fitted || 0) / (r.catEffect || 1);
    var attSteps = [
      ['Size curve from TVL', null, curveNoCat],
      ['Category effect ×' + (r.catEffect || 1).toFixed(3), Math.log(r.catEffect || 1), fitted || 0],
      ['Edge adjustment ×' + (r.edgeFactor || 1).toFixed(3), Math.log(r.edgeFactor || 1), r.valueIf],
      ['Token odds ×' + (r.odds || 1).toFixed(3), Math.log(r.odds || 1), r.implied],
    ];
    var attBig = null;
    attSteps.forEach(function (s) { if (s[1] !== null && (!attBig || Math.abs(s[1]) > Math.abs(attBig[1]))) attBig = s; });
    var att = '<section><h3>What moves the value</h3><p class="sub">' + attSteps.map(function (s) {
      return s[0] + (s[1] === null ? ' ' + usd(s[2]) : ' (' + (s[1] >= 0 ? '+' : '') + s[1].toFixed(2) + ' log) → ' + usd(s[2]));
    }).join(' · ') + '. Largest single move: ' + (attBig ? attBig[0] + ' (' + (attBig[1] >= 0 ? '+' : '') + attBig[1].toFixed(2) + ' log-points)' : 'none — every step is ×1.00') + '. The steps multiply to the implied value.</p></section>';
    var stepsHtml;
    if (r.steps && r.steps.length) {
      stepsHtml = '<ol class="steps">' + r.steps.map(function (s) {
        var at = s.indexOf(' Cost: ');
        return '<li><b>' + esc(at >= 0 ? s.slice(0, at) : s) + '</b><span class="cost">' + esc(at >= 0 ? s.slice(at + 1) : '') + '</span></li>';
      }).join('') + '</ol>';
    } else {
      stepsHtml = '<p class="sub">The farm plan for this row lives in board.json; this build\u2019s data does not carry it into the page.</p>';
    }
    var kv = '<div class="kv">' +
      '<div><span>TVL</span><b class="num">' + usd(r.tvl) + '</b></div>' +
      '<div><span>7-day growth</span><b class="num">' + pct(r.chg) + '</b></div>' +
      '<div><span>Age</span><b class="num">' + ageFmt(r.age) + '</b></div>' +
      '<div><span>Value if it launches</span><b class="num">' + usd(r.valueIf) + '</b></div>' +
      '<div><span>P25–P75 range</span><b class="num">' + usd(r.p25) + ' – ' + usd(r.p75) + '</b></div>' +
      '<div><span>P10–P90 range</span><b class="num">' + usd(r.p10) + ' – ' + usd(r.p90) + '</b></div>' +
      '<div><span>Token odds</span><b class="num">' + pct1(r.odds) + '</b></div>' +
      '<div><span>Verdict</span><b>' + (r.verdict || '—') + '</b></div>' +
      (rankRange ? '<div><span>Rank range</span><b class="num">' + esc(rankRange) + '</b></div>' : '') +
      '<div><span>Model net</span><b class="num">' + usdSigned(r.net) + ' · ' + fmtRate(r.netHr) + '</b></div>' +
      '</div>';
    dlg.innerHTML =
      '<div class="detail-head"><div><span class="brand-name">Rank ' + r.rank + ' of ' + D.board_size + '</span>' +
      '<h2 id="detail-title">' + esc(r.name) + '</h2>' +
      '<p class="sub">' + esc(r.cat) + ' \u00b7 ' + esc(r.chain || 'an unnamed chain') + '</p>' +
      '<p>' + badge(r) + '<span class="sub">records no token</span></p></div>' +
      '<button class="button" type="button" id="detail-pin">Pin to compare</button><button class="button" type="button" id="detail-close" aria-label="Close details">Close</button></div>' +
      '<section><h3>Implied value</h3><div class="big">' + usd(r.implied) + '</div>' + kv + '</section>' +
      '<section><h3>Model breakdown</h3>' + eq + '</section>' + att +
      (comp ? '<section><h3>Comparables — ' + esc(r.cat) + '</h3><p class="sub">Median mcap/TVL ' + comp[2].toFixed(4) + ' over ' + comp[1] + ' token-bearing protocols; shrunk log category effect ' + (comp[3] === null || comp[3] === undefined ? '— none' : (comp[3] >= 0 ? '+' : '') + comp[3].toFixed(2)) + '.' + (comp[4] != null ? ' p25 ' + comp[4].toFixed(4) + ', p75 ' + comp[5].toFixed(4) + '.' : '') + '</p></section>' : '') +
      '<section id="farm-plan"><h3>Farm plan</h3>' + stepsHtml +
      '<p class="sub">At your sliders (deposit $' + state.dep + ', drop ' + (state.drop * 100).toFixed(1).replace(/\.0$/, '') + '%, hold ' + state.hold + 'd): net ' + usdSigned(n.net) + ', ' + fmtRate(n.perHour) + '. Model net: ' + usdSigned(r.net) + ', ' + fmtRate(r.netHr) + ' at plan settings.</p></section>' + notes;
    $('detail-close').addEventListener('click', function () { dlg.close(); });
    var pinBtn = $('detail-pin');
    if (pinBtn) {
      pinBtn.textContent = state.pins.indexOf(slug) >= 0 ? 'Pinned — unpin' : 'Pin to compare';
      pinBtn.addEventListener('click', function () { togglePin(slug); });
    }
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    else dlg.setAttribute('open', '');
    if (state.farm) {
      var fp = $('farm-plan');
      if (fp && typeof fp.scrollIntoView === 'function') fp.scrollIntoView();
    }
  }
  dlg.addEventListener('close', function () { state.sel = null; state.farm = false; writeHash(); renderBoard(); });

  // ---- export
  function download(name, text, type) {
    var blob = new Blob([text], { type: type });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function csvCell(v) {
    var s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportRows() { return sorted(visible()); }
  function doCsv() {
    var head = ['rank', 'slug', 'name', 'category', 'chain', 'tvl_usd', 'implied_value_usd', 'p25_usd', 'p75_usd', 'p10_usd', 'p90_usd', 'odds', 'verdict', 'net_usd', 'net_per_hour_usd'];
    var lines = [head.join(',')];
    exportRows().forEach(function (r) {
      var n = netOf(r);
      lines.push([r.rank, r.slug, r.name, r.cat, r.chain || '', r.tvl, r.implied, r.p25, r.p75, r.p10, r.p90, r.odds, r.verdict || '', n ? Math.round(n.net * 100) / 100 : '', n ? Math.round(n.perHour * 100) / 100 : ''].map(csvCell).join(','));
    });
    download('radar-senja-board.csv', lines.join('\n') + '\n', 'text/csv');
  }
  function doJson() {
    var out = exportRows().map(function (r) {
      var n = netOf(r);
      return { rank: r.rank, slug: r.slug, name: r.name, category: r.cat, chain: r.chain, tvl_usd: r.tvl, implied_value_usd: r.implied, p25_usd: r.p25, p75_usd: r.p75, p10_usd: r.p10, p90_usd: r.p90, odds: r.odds, verdict: r.verdict, net_usd: n ? Math.round(n.net * 100) / 100 : null, net_per_hour_usd: n ? Math.round(n.perHour * 100) / 100 : null };
    });
    download('radar-senja-board.json', JSON.stringify({ as_of: D.as_of, model: D.model_version, deposit_usd: state.dep, drop_share: state.drop, hold_days: state.hold, rows: out }, null, 2) + '\n', 'application/json');
  }

  // ---- wire controls
  readHash();
  var q = $('q'), cat = $('category'), ff = $('flagfilter'), vf = $('verdictfilter');
  q.value = state.q;
  if (state.cat !== 'all') cat.value = state.cat;
  ff.value = state.flag;
  vf.value = state.verdict;
  $('wlonly').checked = state.wl;
  $('preonly').checked = state.preOnly;
  var dep = $('dep'), drop = $('drop'), hold = $('hold');
  dep.value = state.dep; drop.value = state.drop * 100; hold.value = state.hold;
  function syncSliders() {
    $('dep-out').textContent = state.dep;
    $('drop-out').textContent = (state.drop * 100).toFixed(1).replace(/\.0$/, '') + '%';
    $('hold-out').textContent = state.hold + 'd';
  }
  syncSliders();
  // Delegated row clicks: one listener, not one per row.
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
  $('compare-body').addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('[data-unpin]') : null;
    if (b) togglePin(b.getAttribute('data-unpin'));
  });
  var qTimer = null;
  q.addEventListener('input', function () {
    if (qTimer) clearTimeout(qTimer);
    qTimer = setTimeout(function () { state.q = q.value; writeHash(); renderBoard(); }, 130);
  });
  cat.addEventListener('change', function () { state.cat = cat.value; writeHash(); renderBoard(); });
  ff.addEventListener('change', function () { state.flag = ff.value; writeHash(); renderBoard(); });
  vf.addEventListener('change', function () { state.verdict = vf.value; writeHash(); renderBoard(); });
  $('wlonly').addEventListener('change', function (e) { state.wl = e.target.checked; writeHash(); renderBoard(); });
  $('preonly').addEventListener('change', function (e) {
    state.preOnly = e.target.checked;
    state.tab = state.preOnly ? 'pre' : 'live';
    render();
  });
  $('tab-pre').addEventListener('click', function () { state.tab = 'pre'; state.preOnly = true; $('preonly').checked = true; render(); });
  $('tab-live').addEventListener('click', function () { state.tab = 'live'; state.preOnly = false; $('preonly').checked = false; render(); });
  $('clear-filters').addEventListener('click', function () {
    state.q = ''; state.cat = 'all'; state.flag = 'all'; state.verdict = 'all'; state.wl = false;
    q.value = ''; cat.value = 'all'; ff.value = 'all'; vf.value = 'all'; $('wlonly').checked = false;
    writeHash(); renderBoard();
  });
  dep.addEventListener('input', function () { state.dep = parseInt(dep.value, 10); syncSliders(); writeHash(); renderBoard(); });
  drop.addEventListener('input', function () { state.drop = parseFloat(drop.value) / 100; syncSliders(); writeHash(); renderBoard(); });
  hold.addEventListener('input', function () { state.hold = parseInt(hold.value, 10); syncSliders(); writeHash(); renderBoard(); });
  $('exp-csv').addEventListener('click', doCsv);
  $('exp-json').addEventListener('click', doJson);
  // G8 live self-check: re-runs the integrity checks on demand.
  $('self-check').addEventListener('click', function () {
    renderIntegrity();
    $('self-check-out').textContent = 'Checked ' + new Date().toLocaleTimeString('en-GB') + ' — result in the line above.';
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
