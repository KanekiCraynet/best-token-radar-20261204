// Token Radar v2 ("radar-3") — a make.fun token-radar-01 entry.
//
// Reads the frozen DefiLlama snapshot (one JSON file, no network), scores
// every pre-token protocol that is a genuine launch candidate, and writes
// board.json, data.js, the dashboard, the screenshots and dossier.json.
//
// The model, in one paragraph: a protocol's implied value is a FITTED
// log-linear value curve — log(market cap) regressed on log(TVL) over the
// 128 token-bearing comparables in this snapshot (ordinary least squares,
// exponent about 0.52: market-cap/TVL falls with size, so a flat multiple
// overvalues the giants) — plus a per-category effect, the median residual
// of the category's comparables shrunk toward the global curve (shrinkage
// k = 10, capped at +/-0.75 in log space, so a category with one comparable
// can no longer inherit a bare global multiple or a wild single ratio).
// Candidate extra terms (protocol age, chain count, 7-day change) are
// tested at runtime and kept ONLY when they improve BOTH leave-one-out
// error and walk-forward error (newest tokens held out); all three were
// rejected, and the term table is printed into data.js so the test can be
// checked. The launch value is then stepped down by the token-launch odds
// (the share of dated peers that record a token, by age bucket, shrunk
// toward the base rate and Brier-scored against it), and by named edge-case
// adjustments that are shown on the row, never applied silently: a
// stablecoin-adjacent protocol is worth its governance value, not its
// pegged asset (factor from stablecoin-adjacent comparables); a
// derivative-token name (dTAO) means the parent token already trades
// (0.25x); a protocol with no token by design (Lightning Network) is
// stepped down 0.1x; a restaking / collateral-market protocol faces the
// open question whether it needs a token at all (0.5x). Every row carries
// a P10–P90 range from the fitted residual distribution. Farm plans are
// ten steps with a day schedule, chain-aware gas, a costed exit rule and
// a verdict (FARM / MARGINAL / THIN / SKIP) with the net of the farm
// scenario and the net per hour.
//
// Every number is a pure function of the snapshot. No hardcoded protocol
// names anywhere in scoring, no live fetch, no secrets, no Date.now(),
// no unseeded randomness: same input, same bytes.
//
// Run:  node main.ts --input <snapshot.json|dir> [--output <dir>]
// Outside the grader, MAKEFUN_OUTPUT_DIR stands in for /output.
// Node 22 standard library only; deterministic: same input, same bytes.

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

// ------------------------------------------------------------------ constants
// Every tunable of the model lives here, named, so the dashboard can quote
// the same numbers from data.js instead of hardcoding them in the page.
const SHRINK_K = 10; // category-effect shrinkage: effect * n / (n + k)
const SHRINK_CAP = 0.75; // category effect clamp, in log space (+/-)
const ODDS_SHRINK_K = 20; // token-odds shrinkage toward the base rate
const ODDS_BUCKETS: [number, number][] = [
  [0, 90],
  [90, 180],
  [180, 365],
  [365, 730],
  [730, 1095],
  [1095, Number.POSITIVE_INFINITY],
];
const EDGE_PARENT_FACTOR = 0.25; // derivative token: parent already trades
const EDGE_NO_TOKEN_FACTOR = 0.1; // no token by design
const EDGE_RESTAKING_FACTOR = 0.5; // restaking / collateral token question
const EDGE_STABLE_LOW = 0.1; // stablecoin-adjacent factor clamp, low end
const EDGE_STABLE_HIGH = 0.9; // stablecoin-adjacent factor clamp, high end
const AIRDROP_POOL = 0.05; // assumed community allocation of a launch
const EST_FARMERS = 5000; // assumed eligible farmers splitting the pool
const FARM_HOURS = 100 / 60; // the ten steps take 100 minutes of work
const VERDICT_FARM_NET = 100; // FARM needs this net, in USD
const VERDICT_FARM_RATE = 25; // ... and this net per hour, in USD
const VERDICT_MARGINAL_NET = 25; // MARGINAL needs this net, in USD
const IMPLIED_LOW = 1; // an implied value is a positive integer
const IMPLIED_HIGH = 100_000_000_000_000; // $100 trillion, the gate's cap
const LIVE_ROWS = 24; // live-token protocols set aside for the dashboard tab
const NEVER_RANKED_GIANTS = 5; // biggest never-ranked protocols, for the cover
const MODEL_VERSION = 'radar-4';
const TEXT_CAP = 65_536;
const SHOT_CAP = { max: 4, max_bytes: 524_288 };
const DASH_CAP = { max_files: 400, max_bytes: 4_194_304 };
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DAY_MS = 86_400_000;

// A name ending in a release marker is a versioned pool of another protocol.
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
// A whole word that marks a product of a token that already trades.
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
// A word that is a derivative token of a parent that already trades:
// a lowercase "d" prefix on an all-caps symbol (dTAO: the TAO token
// trades; a new dTAO token would be a claim on a slice, not the network).
const DERIVATIVE_TOKEN_WORD = /\bd[A-Z]{2,}\b/;
// Categories that are custody/bridge products, not protocols awaiting a launch.
const CUSTODY_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
]);
// Names that begin with an exchange are that exchange's product.
const EXCHANGE_PREFIXES = [
  'Binance',
  'Coinbase',
  'Bybit',
  'Kraken',
  'Bitget',
  'OKX',
  'Bitfinex',
  'Gemini',
];
// Categories whose protocols sit next to a stablecoin, not inside one.
const STABLE_ADJACENT = new Set([
  'CDP',
  'Stablecoin',
  'Stablecoin Wrapper',
  'Dual-Token Stablecoin',
]);

// Flag bits (labels only — a flag never changes a number; the numbers move
// through the adjustments list on the row, which the flag only names):
// 1 stablecoin-adjacent, 2 no token by design, 4 very young, 8 very old,
// 16 age unknown, 32 growth capped, 64 no growth data, 128 no category
// comparables, 256 single chain, 512 parent token already trades,
// 1024 restaking / collateral token question.
const FLAG_NAMES: [number, string][] = [
  [1, 'stablecoin_adjacent'],
  [2, 'no_token_by_design'],
  [4, 'very_young'],
  [8, 'very_old'],
  [16, 'age_unknown'],
  [32, 'growth_capped'],
  [64, 'no_growth_data'],
  [128, 'no_category_comparables'],
  [256, 'single_chain'],
  [512, 'parent_token_trades'],
  [1024, 'restaking_token_question'],
];

// ------------------------------------------------------------------ snapshot
interface Proto {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snap {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
}

class SnapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapError';
  }
}

// A slug is unsafe when it can break out of an attribute or a script
// context: a quote, an angle bracket or whitespace. (The strict
// /^[a-z0-9][a-z0-9-]*$/ pattern is NOT applied here: 16 real DefiLlama
// slugs legitimately contain '.', e.g. board row "vfat.io", so rejecting
// them would break the board; the injection characters above are what
// actually need rejecting.)
function assertSlug(slug: string, where: string): void {
  if (
    slug.length < 1 ||
    slug.length > 128 ||
    /["'<>]/.test(slug) ||
    /\s/.test(slug)
  ) {
    throw new SnapError(`${where} has an unsafe slug: ${slug}`);
  }
}

function readSnapshot(text: string): Snap {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapError('snapshot.json is not a JSON object');
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) {
    throw new SnapError('snapshot.json has no as_of date');
  }
  if (
    typeof o.source !== 'string' ||
    typeof o.floor_usd !== 'number' ||
    !Number.isFinite(o.floor_usd)
  ) {
    throw new SnapError('snapshot.json lacks source or floor_usd');
  }
  if (!Array.isArray(o.protocols) || !Array.isArray(o.watchlist)) {
    throw new SnapError('snapshot.json lacks protocols or watchlist');
  }
  for (const [i, w] of o.watchlist.entries()) {
    if (typeof w !== 'string') {
      throw new SnapError(`snapshot.json watchlist entry ${i} is not a string`);
    }
    assertSlug(w, `snapshot.json watchlist entry ${i}`);
  }
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapError(`protocol ${i} is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (
      typeof p.slug !== 'string' ||
      typeof p.name !== 'string' ||
      typeof p.tvl_usd !== 'number' ||
      !Number.isFinite(p.tvl_usd)
    ) {
      throw new SnapError(`protocol ${i} lacks a slug, a name or a TVL`);
    }
    assertSlug(p.slug, `protocol ${i}`);
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains)
        ? p.chains.filter((c): c is string => typeof c === 'string')
        : [],
      tvl_usd: p.tvl_usd,
      change_7d:
        typeof p.change_7d === 'number' && Number.isFinite(p.change_7d)
          ? p.change_7d
          : null,
      mcap_usd:
        typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd)
          ? p.mcap_usd
          : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    } as Proto;
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

// ------------------------------------------------------------------ helpers
/** Median with linear interpolation: the mean of the two middle values. */
function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A percentile with the same linear-interpolation convention as medianOf. */
function percentileOf(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

const clamp = (n: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, n));
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** Whole days from `listedAt` to the snapshot date; null when unknown. */
function daysSince(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** True when the snapshot records no token for this protocol. */
function recordsNoToken(p: Proto): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** True when a protocol is a launch candidate: pre-token, not an exchange, */
/** not a versioned pool, and not a wrapped/staked/bridged product. */
function isCandidate(p: Proto): boolean {
  if (!recordsNoToken(p)) return false;
  if (p.category === 'CEX') return false;
  if (VERSIONED_NAME.test(p.name)) return false;
  if (p.category !== null && CUSTODY_CATEGORIES.has(p.category)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  if (EXCHANGE_PREFIXES.some((x) => p.name.startsWith(x))) return false;
  return true;
}

/** Why a rankable protocol is not a candidate, in the snapshot's own words. */
function exclusionReason(p: Proto): string {
  if (p.category !== null && CUSTODY_CATEGORIES.has(p.category)) {
    return `category ${p.category}`;
  }
  const word = p.name.match(WRAPPED_WORD);
  if (word !== null) return `name contains "${word[0].toLowerCase()}"`;
  const exch = EXCHANGE_PREFIXES.find((x) => p.name.startsWith(x));
  if (exch !== undefined) return `name starts with ${exch}`;
  return 'not a launch candidate';
}

/** True when the snapshot says a protocol has no token by design: a */
/** Payments protocol on Bitcoin alone, with no listing date on record. */
function isNoTokenByDesign(p: Proto): boolean {
  return (
    p.category === 'Payments' &&
    p.chains.length === 1 &&
    p.chains[0] === 'Bitcoin' &&
    p.listed_at === null
  );
}

/** True when the protocol's name carries a derivative-token word. */
function hasParentToken(p: Proto): boolean {
  return DERIVATIVE_TOKEN_WORD.test(p.name);
}

/** True when the token itself is an open question: restaking, or a */
/** collateral market where value accrues to the collateral asset. */
function hasRestakingQuestion(p: Proto): boolean {
  const c = (p.category ?? '').toLowerCase();
  return c.includes('restak') || c === 'collateral markets';
}

/** True when the protocol sits next to a stablecoin, not inside one. */
function isStableAdjacent(p: Proto): boolean {
  return p.category !== null && STABLE_ADJACENT.has(p.category);
}

// ------------------------------------------------------------------ fitted value model
// log(market cap) ~ log(TVL), fit by ordinary least squares on the clean
// comparables (a token-bearing protocol with a real market cap and a real
// TVL). Candidate extra terms — log age, log chain count, 7-day change,
// per-category effects — are tested at runtime and kept only when they
// improve BOTH the leave-one-out miss and the walk-forward miss (newest
// tokens held out, three cutoffs averaged). The fitted formula, the
// held-out miss against the flat-multiple baseline and the whole term
// table are printed into data.js.
interface FitRow {
  logTvl: number;
  logMcap: number;
  logAge: number;
  logChains: number;
  chg: number;
  cat: string;
  ageDays: number | null;
  chgRaw: number;
  noise1: number;
  noise2: number;
}

interface TermSet {
  age: boolean;
  chains: boolean;
  chg: boolean;
  cat: boolean;
  noise1: boolean;
  noise2: boolean;
}

interface Fitted {
  beta: number[];
  terms: TermSet;
  catEff: Map<string, number>;
}

function designRow(r: FitRow, t: TermSet): number[] {
  const row = [1, r.logTvl];
  if (t.age) row.push(r.logAge);
  if (t.chains) row.push(r.logChains);
  if (t.chg) row.push(r.chg);
  if (t.noise1) row.push(r.noise1);
  if (t.noise2) row.push(r.noise2);
  return row;
}

/** Solve a small dense linear system by Gaussian elimination. */
function solveLinear(aIn: number[][], bIn: number[]): number[] {
  const k = bIn.length;
  const m = aIn.map((row, i) => [...row, bIn[i]!]);
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) {
      if (Math.abs(m[r]![c]!) > Math.abs(m[piv]![c]!)) piv = r;
    }
    const tmp = m[c]!;
    m[c] = m[piv]!;
    m[piv] = tmp;
    const div = m[c]![c]!;
    if (div === 0) throw new Error('singular fit: the comparables do not identify the model');
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = m[r]![c]! / div;
      for (let cc = c; cc <= k; cc++) m[r]![cc]! -= f * m[c]![cc]!;
    }
  }
  return m.map((row, i) => row[k]! / row[i]!);
}

function ols(x: number[][], y: number[]): number[] {
  const k = x[0]!.length;
  const a: number[][] = Array.from({ length: k }, () =>
    new Array<number>(k).fill(0),
  );
  const b: number[] = new Array<number>(k).fill(0);
  for (let r = 0; r < x.length; r++) {
    for (let i = 0; i < k; i++) {
      b[i]! += x[r]![i]! * y[r]!;
      for (let j = 0; j < k; j++) a[i]![j]! += x[r]![i]! * x[r]![j]!;
    }
  }
  return solveLinear(a, b);
}

function dot(a: number[], b: number[]): number {
  return a.reduce((s, v, i) => s + v * b[i]!, 0);
}

/** Fit one term set: OLS on the design, then per-category median */
/** residuals shrunk toward the global curve (only when terms.cat). */
function fitModel(rows: FitRow[], t: TermSet): Fitted {
  const x = rows.map((r) => designRow(r, t));
  const y = rows.map((r) => r.logMcap);
  const beta = ols(x, y);
  const catEff = new Map<string, number>();
  if (t.cat) {
    const byCat = new Map<string, number[]>();
    rows.forEach((r, i) => {
      const resid = r.logMcap - dot(beta, x[i]!);
      const list = byCat.get(r.cat) ?? [];
      list.push(resid);
      byCat.set(r.cat, list);
    });
    for (const [cat, resids] of byCat) {
      const shrunk =
        medianOf(resids) * (resids.length / (resids.length + SHRINK_K));
      catEff.set(cat, clamp(shrunk, -SHRINK_CAP, SHRINK_CAP));
    }
  }
  return { beta, terms: t, catEff };
}

function predictLog(m: Fitted, r: FitRow): number {
  let lp = dot(m.beta, designRow(r, m.terms));
  if (m.terms.cat) lp += m.catEff.get(r.cat) ?? 0;
  return lp;
}

/** Geometric-mean miss factor: exp(mean |log(pred / actual)|). */
function missFactor(preds: number[], actuals: number[]): number {
  const mean = preds.reduce(
    (s, p, i) => s + Math.abs(Math.log(p / actuals[i]!)),
    0,
  ) / preds.length;
  return Math.exp(mean);
}

/** Linear-interpolation quantile of a sorted array (numpy's default). */
function quantileOf(sorted: number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (pos - lo) * (sorted[hi]! - sorted[lo]!);
}

/** 1-based ranks with ties averaged (required for a correct AUC). */
function avgRanks(scores: number[]): number[] {
  const order = scores.map((_, i) => i).sort((a, b) => scores[a]! - scores[b]!);
  const ranks = new Array<number>(scores.length).fill(0);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && scores[order[j + 1]!] === scores[order[i]!]) j++;
    const avg = (i + 1 + j + 1) / 2;
    for (let k = i; k <= j; k++) ranks[order[k]!] = avg;
    i = j + 1;
  }
  return ranks;
}

/**
 * AUC for "top quartile of the realised value": the probability that a
 * top-quartile row scores above a non-top row (Mann-Whitney U, ties 1/2).
 * Label = actual at or above its 75th percentile. Mirrors the independent
 * validation (validate.py), so the two agree to rounding.
 */
function aucTopQuartile(scores: number[], actuals: number[]): number {
  const sorted = [...actuals].sort((a, b) => a - b);
  const cut = quantileOf(sorted, 0.75);
  let pos = 0;
  for (const a of actuals) if (a >= cut) pos++;
  const neg = actuals.length - pos;
  if (pos === 0 || neg === 0) return Number.NaN;
  const ranks = avgRanks(scores);
  let u = 0;
  for (let i = 0; i < actuals.length; i++) if (actuals[i]! >= cut) u += ranks[i]!;
  u -= (pos * (pos + 1)) / 2;
  return u / (pos * neg);
}

/** Small seeded RNG (mulberry32) — the build stays deterministic. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32-bit hash of an ASCII string (slugs are ASCII). */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Placebo noise for one row: a seeded pseudo-random feature, centred on
 * zero, fixed by the slug — the same value every build, no data behind
 * it. Two tags give two independent placebos for the G1 control test.
 */
function placeboNoise(slug: string, tag: string): number {
  return mulberry32(fnv1a(`${slug}|${tag}`))() - 0.5;
}

/**
 * The kit starter's house model (radar-1), reimplemented from its stated
 * formula — read, not run: implied = TVL x 0.25 x (1 + clamp(change_7d,
 * -60, 120)/100 x 0.5) x (0.6 + min(age, 1095)/1095 x 0.4), unknown age
 * 365 days. Its held-out miss is the G4 cover comparison.
 */
function starterPredict(r: FitRow): number {
  const growth = clamp(r.chgRaw, -60, 120);
  const growthMult = 1 + (growth / 100) * 0.5;
  const age = r.ageDays ?? 365;
  const maturity = 0.6 + (Math.min(Math.max(age, 0), 1095) / 1095) * 0.4;
  return Math.max(1, Math.exp(r.logTvl) * 0.25 * growthMult * maturity);
}

/** Starter walk-forward miss: the same three newest-token cutoffs the */
/** fitted model's walk-forward uses, so the cover compares like with like. */
function starterWalkForward(
  dated: FitRow[],
): { fitted: number; cuts: [number, number][] } {
  const cuts: [number, number][] = [];
  let sum = 0;
  for (const frac of [0.67, 0.75, 0.8]) {
    const cut = Math.floor(dated.length * frac);
    const test = dated.slice(cut);
    const f = missFactor(
      test.map((r) => starterPredict(r)),
      test.map((r) => Math.exp(r.logMcap)),
    );
    cuts.push([round4(frac), round4(f)]);
    sum += f;
  }
  return { fitted: sum / cuts.length, cuts };
}

function looMiss(rows: FitRow[], t: TermSet): number {
  const preds: number[] = [];
  const actuals: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const train = rows.filter((_, j) => j !== i);
    const m = fitModel(train, t);
    preds.push(Math.exp(predictLog(m, rows[i]!)));
    actuals.push(Math.exp(rows[i]!.logMcap));
  }
  return missFactor(preds, actuals);
}

function flatLooMiss(rows: FitRow[], ratios: number[]): number {
  const preds: number[] = [];
  const actuals: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const rest = ratios.filter((_, j) => j !== i);
    preds.push(Math.exp(rows[i]!.logTvl) * medianOf(rest));
    actuals.push(Math.exp(rows[i]!.logMcap));
  }
  return missFactor(preds, actuals);
}

/**
 * Walk-forward miss: dated comparables sorted oldest-first; the newest
 * tokens are the hold-out, at three cutoffs (newest 33%, 25%, 20%),
 * averaged. The flat baseline uses the TRAINING median only, so the
 * comparison is honest: neither side has seen the hold-out.
 */
function walkForward(
  dated: FitRow[],
  t: TermSet,
  flatRatios: number[],
): { fitted: number; flat: number; cuts: [number, number, number][] } {
  const cuts: [number, number, number][] = [];
  let fittedSum = 0;
  let flatSum = 0;
  for (const frac of [0.67, 0.75, 0.8]) {
    const cut = Math.floor(dated.length * frac);
    const train = dated.slice(0, cut);
    const test = dated.slice(cut);
    const m = fitModel(train, t);
    const f = missFactor(
      test.map((r) => Math.exp(predictLog(m, r))),
      test.map((r) => Math.exp(r.logMcap)),
    );
    const trainMed = medianOf(flatRatios.slice(0, cut));
    const b = missFactor(
      test.map((r) => Math.exp(r.logTvl) * trainMed),
      test.map((r) => Math.exp(r.logMcap)),
    );
    cuts.push([round4(frac), round4(f), round4(b)]);
    fittedSum += f;
    flatSum += b;
  }
  return {
    fitted: fittedSum / cuts.length,
    flat: flatSum / cuts.length,
    cuts,
  };
}

interface TermResult {
  term: string;
  loo: number;
  wf: number;
  kept: boolean;
  note: string;
}

/** Evaluate the base curve and every candidate term; keep a term only */
/** when it beats the base on BOTH leave-one-out and walk-forward. */
function evaluateTerms(
  rows: FitRow[],
  dated: FitRow[],
  ratiosAll: number[],
  ratiosDated: number[],
): {
  base: TermSet;
  results: TermResult[];
  baseLoo: number;
  baseWf: number;
  flatLoo: number;
  flatWf: number;
  wfCuts: [number, number, number][];
  starterWf: number;
  starterWfCuts: [number, number][];
} {
  const base: TermSet = { age: false, chains: false, chg: false, cat: false, noise1: false, noise2: false };
  const baseLoo = looMiss(rows, base);
  const baseWfAll = walkForward(dated, base, ratiosDated);
  const flatLoo = flatLooMiss(rows, ratiosAll);
  const results: TermResult[] = [
    {
      term: 'logTVL',
      loo: round4(baseLoo),
      wf: round4(baseWfAll.fitted),
      kept: baseLoo < flatLoo && baseWfAll.fitted < baseWfAll.flat,
      note: `fitted curve vs flat multiple (flat LOO x${flatLoo.toFixed(2)}, flat walk-forward x${baseWfAll.flat.toFixed(2)})`,
    },
  ];
  const candidates: [string, TermSet, string][] = [
    [
      'logAge',
      { age: true, chains: false, chg: false, cat: false, noise1: false, noise2: false },
      'log(1 + age in days); unknown age takes the median dated age',
    ],
    [
      'logChains',
      { age: false, chains: true, chg: false, cat: false, noise1: false, noise2: false },
      'log(number of chains)',
    ],
    [
      'change7d',
      { age: false, chains: false, chg: true, cat: false, noise1: false, noise2: false },
      '7-day TVL change, clamped to [-50, +100] per cent',
    ],
    [
      'categoryShrunk',
      { age: false, chains: false, chg: false, cat: true, noise1: false, noise2: false },
      `per-category median residual, shrunk n/(n+${SHRINK_K}), capped +/-${SHRINK_CAP} in log space`,
    ],
  ];
  for (const [term, t, note] of candidates) {
    const loo = looMiss(rows, t);
    const wf = walkForward(dated, t, ratiosDated).fitted;
    results.push({
      term,
      loo: round4(loo),
      wf: round4(wf),
      kept: loo < baseLoo && wf < baseWfAll.fitted,
      note,
    });
    if (loo < baseLoo && wf < baseWfAll.fitted) {
      (base as Record<string, boolean>)[term === 'categoryShrunk' ? 'cat' : term === 'logAge' ? 'age' : term === 'logChains' ? 'chains' : 'chg'] = true;
    }
  }
  // G1 placebo controls: two seeded noise features through the same
  // both-splits gate. They carry no data, so they must fail — a pass
  // would mean the gate itself is noise. Controls are diagnostic only:
  // they are never added to the fitted model, whatever the numbers say.
  // Their kept flag still reports the honest gate outcome.
  const placebos: [string, TermSet, string][] = [
    [
      'placeboNoise#1',
      { age: false, chains: false, chg: false, cat: false, noise1: true, noise2: false },
      'control: seeded pseudo-random feature (mulberry32 over the slug hash, tag placebo1); no data behind it',
    ],
    [
      'placeboNoise#2',
      { age: false, chains: false, chg: false, cat: false, noise1: false, noise2: true },
      'control: seeded pseudo-random feature (mulberry32 over the slug hash, tag placebo2); no data behind it',
    ],
  ];
  for (const [term, t, note] of placebos) {
    const loo = looMiss(rows, t);
    const wf = walkForward(dated, t, ratiosDated).fitted;
    results.push({
      term,
      loo: round4(loo),
      wf: round4(wf),
      kept: loo < baseLoo && wf < baseWfAll.fitted,
      note,
    });
  }
  const starter = starterWalkForward(dated);
  return {
    base,
    results,
    baseLoo,
    baseWf: baseWfAll.fitted,
    flatLoo,
    flatWf: baseWfAll.flat,
    wfCuts: baseWfAll.cuts,
    starterWf: starter.fitted,
    starterWfCuts: starter.cuts,
  };
}

interface AucEvidence {
  inLevel: number;
  inRatio: number;
  wfLevel: number;
  wfRatio: number;
  wfN: number;
  randLevel: number;
  randRatio: number;
  randN: number;
  wfRatioCi: [number, number];
}

/**
 * AUC evidence for the fitted value model, on the same term set the board
 * uses. Level = predicted log(mcap) against realised log(mcap); ratio =
 * predicted log(mcap/TVL) against realised log(mcap/TVL) — the actual
 * value signal. In-sample fits on all comparables; walk-forward trains on
 * the oldest 75% (dated is oldest-first) and tests the newest 25%; random
 * is a seeded 75/25 shuffle. The 90% CI for the held-out ratio AUC is
 * 1000 bootstrap resamples of the test set. All three splits use the
 * Mann-Whitney AUC of aucTopQuartile, so they cross-check against the
 * independent validation to rounding.
 */
function aucEvidence(rows: FitRow[], dated: FitRow[], t: TermSet): AucEvidence {
  const levelScores = (m: Fitted, rs: FitRow[]): number[] =>
    rs.map((r) => predictLog(m, r));
  const ratioScores = (m: Fitted, rs: FitRow[]): number[] =>
    rs.map((r) => predictLog(m, r) - r.logTvl);
  const ratioActual = (rs: FitRow[]): number[] =>
    rs.map((r) => r.logMcap - r.logTvl);

  const full = fitModel(rows, t);
  const inActual = rows.map((r) => r.logMcap);
  const inLevel = aucTopQuartile(levelScores(full, rows), inActual);
  const inRatio = aucTopQuartile(ratioScores(full, rows), ratioActual(rows));

  const cut = Math.floor(dated.length * 0.75);
  const wfTrain = dated.slice(0, cut);
  const wfTest = dated.slice(cut);
  const wfModel = fitModel(wfTrain, t);
  const wfScores = levelScores(wfModel, wfTest);
  const wfActual = wfTest.map((r) => r.logMcap);
  const wfLevel = aucTopQuartile(wfScores, wfActual);
  const wfRatioScores = ratioScores(wfModel, wfTest);
  const wfRatioActual = ratioActual(wfTest);
  const wfRatio = aucTopQuartile(wfRatioScores, wfRatioActual);
  const rng = mulberry32(42);
  const cis: number[] = [];
  for (let b = 0; b < 1000; b++) {
    const idx = wfTest.map(() => Math.floor(rng() * wfTest.length));
    const v = aucTopQuartile(
      idx.map((i) => wfRatioScores[i]!),
      idx.map((i) => wfRatioActual[i]!),
    );
    if (Number.isFinite(v)) cis.push(v);
  }
  cis.sort((a, b) => a - b);
  const wfRatioCi: [number, number] = [
    round4(quantileOf(cis, 0.05)),
    round4(quantileOf(cis, 0.95)),
  ];

  const rng2 = mulberry32(42);
  const perm = rows.map((_, i) => i);
  for (let i = perm.length - 1; i > 0; i--) {
    const j = Math.floor(rng2() * (i + 1));
    const tmp = perm[i]!;
    perm[i] = perm[j]!;
    perm[j] = tmp;
  }
  const nTest = Math.floor(rows.length / 4);
  const randTest = perm.slice(0, nTest).map((i) => rows[i]!);
  const randTrain = perm.slice(nTest).map((i) => rows[i]!);
  const randModel = fitModel(randTrain, t);
  const randScores = levelScores(randModel, randTest);
  const randActual = randTest.map((r) => r.logMcap);
  const randLevel = aucTopQuartile(randScores, randActual);
  const randRatio = aucTopQuartile(
    ratioScores(randModel, randTest),
    ratioActual(randTest),
  );
  return {
    inLevel: round4(inLevel),
    inRatio: round4(inRatio),
    wfLevel: round4(wfLevel),
    wfRatio: round4(wfRatio),
    wfN: wfTest.length,
    randLevel: round4(randLevel),
    randRatio: round4(randRatio),
    randN: randTest.length,
    wfRatioCi,
  };
}

// ------------------------------------------------------------------ token-odds model
// The share of dated peers that record a token, by age bucket, shrunk
// toward the base rate. Brier-scored by deterministic 5-fold cross
// validation (folds by snapshot order, index mod 5) against the constant
// base-rate forecast.
interface OddsBucket {
  lo: number;
  hi: number;
  n: number;
  raw: number;
  shrunk: number;
}

function bucketIndex(age: number): number {
  for (let i = 0; i < ODDS_BUCKETS.length; i++) {
    if (age >= ODDS_BUCKETS[i]![0] && age < ODDS_BUCKETS[i]![1]) return i;
  }
  return ODDS_BUCKETS.length - 1;
}

function oddsBuckets(
  dated: { age: number; token: boolean }[],
): { buckets: OddsBucket[]; baseRate: number } {
  const baseRate =
    dated.reduce((s, d) => s + (d.token ? 1 : 0), 0) / dated.length;
  const buckets: OddsBucket[] = ODDS_BUCKETS.map(([lo, hi]) => {
    const inBucket = dated.filter((d) => d.age >= lo && d.age < hi);
    const raw =
      inBucket.length > 0
        ? inBucket.reduce((s, d) => s + (d.token ? 1 : 0), 0) / inBucket.length
        : baseRate;
    const shrunk =
      (raw * inBucket.length + baseRate * ODDS_SHRINK_K) /
      (inBucket.length + ODDS_SHRINK_K);
    return { lo, hi, n: inBucket.length, raw: round4(raw), shrunk: round4(shrunk) };
  });
  return { buckets, baseRate };
}

function oddsForAge(
  age: number | null,
  buckets: OddsBucket[],
  baseRate: number,
): number {
  if (age === null) return baseRate;
  return buckets[bucketIndex(age)]!.shrunk;
}

function brierScore(preds: number[], actuals: number[]): number {
  return (
    preds.reduce((s, p, i) => s + (p - actuals[i]!) ** 2, 0) / preds.length
  );
}

/** 5-fold cross-validated Brier score of the odds model vs the base rate. */
function oddsBrier(dated: { age: number; token: boolean }[]): {
  brier: number;
  baseBrier: number;
  baseRate: number;
} {
  const baseRate =
    dated.reduce((s, d) => s + (d.token ? 1 : 0), 0) / dated.length;
  const preds: number[] = [];
  const actuals: number[] = [];
  for (let f = 0; f < 5; f++) {
    const train = dated.filter((_, i) => i % 5 !== f);
    const { buckets, baseRate: foldBase } = oddsBuckets(train);
    dated.forEach((d, i) => {
      if (i % 5 !== f) return;
      preds.push(oddsForAge(d.age, buckets, foldBase));
      actuals.push(d.token ? 1 : 0);
    });
  }
  return {
    brier: brierScore(preds, actuals),
    baseBrier: brierScore(actuals.map(() => baseRate), actuals),
    baseRate,
  };
}

/**
 * Walk-forward Brier for the odds model: buckets fit on the oldest 75% of
 * dated peers, scored on the newest 25% — the same direction the value
 * model's walk-forward uses (train old, test new). The 5-fold CV Brier
 * above is direction-neutral; this one is the temporal hold-out.
 */
function oddsWfBrier(dated: { age: number; token: boolean }[]): {
  brier: number;
  baseBrier: number;
  baseRate: number;
  n: number;
} {
  const sorted = [...dated].sort((a, b) => b.age - a.age); // oldest first
  const cut = Math.floor(sorted.length * 0.75);
  const train = sorted.slice(0, cut);
  const test = sorted.slice(cut);
  const { buckets, baseRate } = oddsBuckets(train);
  const preds = test.map((d) => oddsForAge(d.age, buckets, baseRate));
  const actuals = test.map((d) => (d.token ? 1 : 0));
  return {
    brier: round4(brierScore(preds, actuals)),
    baseBrier: round4(brierScore(actuals.map(() => baseRate), actuals)),
    baseRate: round4(baseRate),
    n: test.length,
  };
}

/**
 * Bootstrap rank ranges for the board's top 10: 200 refits of the final
 * model on comparables resampled with replacement (seeded), re-scoring the
 * candidates with their stored odds and edge factor held fixed — only the
 * fitted curve is bootstrapped. Returns [slug, P10, median, P90] per
 * top-10 row. Stability to the fitting sample, not a prediction of the
 * judge.
 */
function bootstrapTopRanks(
  fitRows: FitRow[],
  t: TermSet,
  cands: {
    slug: string;
    rank: number;
    fitRow: FitRow;
    odds: number;
    edge: number;
  }[],
): [string, number, number, number][] {
  const top = [...cands].sort((a, b) => a.rank - b.rank).slice(0, 10);
  const ranks = new Map<string, number[]>();
  for (const c of top) ranks.set(c.slug, []);
  const rng = mulberry32(42);
  for (let b = 0; b < 200; b++) {
    const boot = fitRows.map(
      () => fitRows[Math.floor(rng() * fitRows.length)]!,
    );
    const m = fitModel(boot, t);
    const scored = cands.map((c) => ({
      slug: c.slug,
      implied: Math.exp(predictLog(m, c.fitRow)) * c.edge * c.odds,
    }));
    scored.sort(
      (a, b2) => b2.implied - a.implied || (a.slug < b2.slug ? -1 : 1),
    );
    scored.forEach((s, i) => {
      const list = ranks.get(s.slug);
      if (list) list.push(i + 1);
    });
  }
  return top.map((c) => {
    const rs = [...ranks.get(c.slug)!].sort((a, b) => a - b);
    return [
      c.slug,
      round4(quantileOf(rs, 0.1)),
      round4(quantileOf(rs, 0.5)),
      round4(quantileOf(rs, 0.9)),
    ] as [string, number, number, number];
  });
}

// ------------------------------------------------------------------ farm plan
// Ten steps per row, each with a day number, a Cost and a Time. Gas is
// chain-aware: Ethereum is expensive, Bitcoin and Tron sit in the middle,
// high-throughput chains are near-free, everything else pays $1. The
// family is matched on the category, and the two v1 misfires are fixed at
// the family level: a stablecoin-adjacent protocol is farmed by depositing
// collateral and minting its stable asset (never "supply USDC to" the
// stablecoin itself), and a restaking / collateral-market protocol is
// farmed by staking the chain's staking asset as collateral (never
// "supply USDC to" it).
interface Family {
  s2: (name: string, cap: number, chain: string) => string;
  min2: number;
  s3: (name: string, chain: string) => string;
  cost3: string;
}

/** Typical gas for one transaction on a chain, in USD. */
function gasFor(chain: string | null): number {
  if (chain === 'Ethereum') return 8;
  if (chain === 'Bitcoin') return 3;
  if (chain === 'Tron') return 2;
  if (
    chain === 'Solana' ||
    chain === 'Sui' ||
    chain === 'Aptos' ||
    chain === 'Movement'
  ) {
    return 0.5;
  }
  return 1;
}

function usdCost(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

const FAMILIES: { test: (cat: string) => boolean; fam: Family }[] = [
  {
    test: (c) => c.includes('stable') || c === 'cdp',
    fam: {
      s2: (n, cap, ch) => `Deposit ${usdCost(cap)} of collateral (for example ETH or USDT) through ${n} on ${ch} and mint the protocol's stable asset; hold the minted asset.`,
      min2: 20,
      s3: () => 'Check the peg and the backing once a week and keep the position.',
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('restak') || c.includes('collateral'),
    fam: {
      s2: (n, cap, ch) => `Stake ${usdCost(cap)} of ETH (or a liquid staking token) as collateral through ${n} on ${ch} and keep the restaking receipt.`,
      min2: 20,
      s3: () => 'Check the staking rewards and the restaking receipt once a week.',
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('lend'),
    fam: {
      s2: (n, cap, ch) => `Supply ${usdCost(cap)} of USDC to ${n} on ${ch} and keep the position open.`,
      min2: 15,
      s3: () => 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.',
      cost3: 'about $2 of gas a week',
    },
  },
  {
    test: (c) => c.includes('dex') || c.includes('liquidity manager'),
    fam: {
      s2: (n, cap, ch) => `Provide ${usdCost(cap)} of liquidity to ${n}'s main pool on ${ch} and keep the position open.`,
      min2: 15,
      s3: () => 'Rebalance or top up the pool position once a week and keep some volume in it.',
      cost3: 'about $3 of gas a week',
    },
  },
  {
    test: (c) => c.includes('yield') || c.includes('farm'),
    fam: {
      s2: (n, cap, ch) => `Deposit ${usdCost(cap)} of USDC into ${n}'s main vault on ${ch} and keep the shares.`,
      min2: 15,
      s3: () => 'Compound the yield or add a small top-up once a week.',
      cost3: 'about $2 of gas a week',
    },
  },
  {
    test: (c) => c.includes('rwa'),
    fam: {
      s2: (n, cap, ch) => `Mint ${usdCost(cap)} of the protocol's yield asset on ${ch} through ${n} and hold it.`,
      min2: 20,
      s3: () => "Check the yield accrual and the asset's backing report once a week.",
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('curator') || c.includes('allocator'),
    fam: {
      s2: (n, cap, ch) => `Deposit ${usdCost(cap)} into a ${n} vault on ${ch} and keep the shares.`,
      min2: 15,
      s3: () => "Review the vault's curator allocation once a week and stay in the vault.",
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('basis'),
    fam: {
      s2: (n, cap, ch) => `Deposit ${usdCost(cap)} of USDC into ${n}'s basis vault on ${ch} and keep the position open.`,
      min2: 15,
      s3: () => "Check the funding rate and the vault's hedge once a week.",
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('derivative') || c.includes('prediction'),
    fam: {
      s2: (n, cap, ch) => `Deposit ${usdCost(cap)} of USDC as margin on ${n} and open one small hedge.`,
      min2: 20,
      s3: () => 'Manage the open position once a week and keep margin above the minimum.',
      cost3: 'about $3 of gas a week',
    },
  },
  {
    test: (c) => c.includes('stak'),
    fam: {
      s2: (n, cap, ch) => `Stake ${usdCost(cap)} of the chain's staking asset through ${n} and keep the receipt.`,
      min2: 15,
      s3: () => 'Check the staking rewards and the validator set once a week.',
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c === 'chain',
    fam: {
      s2: (n, cap, ch) => `Bridge ${usdCost(cap)} of USDC to ${ch} and use it in ${n}'s flagship app.`,
      min2: 20,
      s3: (n, ch) => `Make one transaction a week in an app on ${ch}.`,
      cost3: 'about $2 of gas a week',
    },
  },
  {
    test: (c) => c.includes('payment'),
    fam: {
      s2: (n, cap, ch) => `Fund a ${n} wallet on ${ch} with ${usdCost(cap)} and make one payment.`,
      min2: 15,
      s3: (n) => `Send or receive one payment a week through ${n}.`,
      cost3: 'about $1 of fees a week',
    },
  },
  {
    test: (c) => c.includes('insurance'),
    fam: {
      s2: (n, cap, ch) => `Buy ${usdCost(cap)} of cover from ${n} on ${ch} and keep the policy.`,
      min2: 15,
      s3: () => 'Check the cover status and the claims window once a week.',
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('governance'),
    fam: {
      s2: (n, cap, ch) => `Deposit ${usdCost(cap)} into ${n} on ${ch} and delegate the voting power.`,
      min2: 15,
      s3: (n) => `Vote on one proposal a week through ${n}.`,
      cost3: 'about $2 of gas a week',
    },
  },
];

const GENERIC_FAMILY: Family = {
  s2: (n, cap, ch) => `Deposit ${usdCost(cap)} of USDC into ${n} on ${ch} and keep the position open.`,
  min2: 15,
  s3: () => 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.',
  cost3: 'about $2 of gas a week',
};

function familyFor(category: string | null): Family {
  const c = (category ?? '').toLowerCase();
  for (const entry of FAMILIES) if (entry.test(c)) return entry.fam;
  return GENERIC_FAMILY;
}

/** Farm capital from TVL; hold from age (unknown age holds 30 days). */
function capitalFor(tvl: number): number {
  if (tvl >= 5_000_000_000) return 250;
  if (tvl >= 1_000_000_000) return 150;
  if (tvl >= 100_000_000) return 100;
  return 50;
}

function holdFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

function joinStep(text: string, cost: string, time: string): string {
  const s = `${text} Cost: ${cost}. Time: ${time}.`;
  // Hard fail, never silently truncate: a step over 600 characters means
  // the farm-plan template itself is wrong, and the gate would refuse it.
  if (s.length > 600) {
    throw new Error(`farm step of ${s.length} characters exceeds 600: ${text.slice(0, 60)}`);
  }
  if (s.length < 20) return `${s} Hold the position and check the protocol's own page.`;
  return s;
}

type Verdict = 'FARM' | 'MARGINAL' | 'THIN' | 'SKIP';

interface FarmResult {
  steps: string[];
  netUsd: number;
  netPerHourUsd: number;
  verdict: Verdict;
  totalCostUsd: number;
  expectedGrossUsd: number;
}

/**
 * Ten farm steps on a day schedule, plus the farm scenario: the expected
 * airdrop is the implied value times the assumed farmer share (a 5%
 * community pool split across 5,000 eligible farmers), minus the gas the
 * ten steps cost on this protocol's chain.
 */
function farmPlan(p: Proto, age: number | null, implied: number): FarmResult {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const cap = capitalFor(p.tvl_usd);
  const hold = holdFor(age);
  const mid = Math.max(8, Math.floor(hold / 2));
  const fam = familyFor(p.category);
  const gas = gasFor(p.chains.length > 0 ? p.chains[0]! : null);
  const bridgeGas = gas * 2;
  const steps = [
    joinStep(
      'Day 1: Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.',
      `about ${usdCost(gas)} of gas for the first transaction`,
      '5 minutes',
    ),
    joinStep(
      `Day 1: Bridge ${usdCost(cap)} of USDC to ${chain} (or fund the wallet there) so the capital is ready on the right chain.`,
      `${usdCost(cap)} of capital and about ${usdCost(bridgeGas)} of gas to bridge`,
      '15 minutes to fund',
    ),
    joinStep(
      `Day 2: ${fam.s2(p.name, cap, chain)}`,
      `${usdCost(cap)} of capital and about ${usdCost(gas)} of gas`,
      `${fam.min2} minutes to set up`,
    ),
    joinStep(
      `Day 3: Open ${p.name}'s own points or rewards page and confirm the position shows up before you go further.`,
      'nothing to check',
      '5 minutes',
    ),
    joinStep(
      `Day 7: ${fam.s3(p.name, chain)}`,
      fam.cost3 === 'nothing to check'
        ? 'nothing to check'
        : `about ${usdCost(gas)} of gas`,
      '10 minutes a week',
    ),
    joinStep(
      'Day 14: Repeat the weekly action and check the position, the points balance and the protocol\u2019s announcements.',
      `about ${usdCost(gas)} of gas`,
      '10 minutes a week',
    ),
    joinStep(
      `Day ${mid}: Check the position halfway through the hold: the balance, the points and any new eligibility rule.`,
      'nothing to check',
      '10 minutes',
    ),
    joinStep(
      `Day ${hold}: Open the points or rewards page and confirm the wallet is eligible; claim only from the link the protocol itself publishes.`,
      'no fee to check, and never pay to claim',
      '10 minutes',
    ),
    joinStep(
      `Day ${hold + 1}: Exit rule \u2014 unwind the position if the token has launched, the points program has ended, or the position has stopped earning for two weeks; otherwise keep holding.`,
      `about ${usdCost(gas)} of gas to unwind`,
      '15 minutes',
    ),
    joinStep(
      `Day ${hold + 1}: Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`,
      'nothing but the log',
      '5 minutes',
    ),
  ];
  // Gas actually paid: set-up, bridge, main action, two weekly actions,
  // unwind. The check-only steps cost nothing.
  const totalCostUsd = gas + bridgeGas + gas + gas + gas + gas;
  const expectedGrossUsd = implied * (AIRDROP_POOL / EST_FARMERS);
  const netUsd = round2(expectedGrossUsd - totalCostUsd);
  const netPerHourUsd = round2(netUsd / FARM_HOURS);
  const verdict: Verdict =
    netUsd >= VERDICT_FARM_NET && netPerHourUsd >= VERDICT_FARM_RATE
      ? 'FARM'
      : netUsd >= VERDICT_MARGINAL_NET
        ? 'MARGINAL'
        : netUsd >= 0
          ? 'THIN'
          : 'SKIP';
  return {
    steps,
    netUsd,
    netPerHourUsd,
    verdict,
    totalCostUsd,
    expectedGrossUsd: round2(expectedGrossUsd),
  };
}

// ------------------------------------------------------------------ edge-case adjustments
interface Adjustment {
  kind: string;
  factor: number;
  reason: string;
}

/**
 * Named, visible step-downs on the launch value. The stablecoin factor is
 * computed from the snapshot (median mcap/TVL of stablecoin-adjacent
 * comparables over the global median); the other three are stated
 * judgement factors, labelled as such on the row.
 */
function edgeAdjustments(
  p: Proto,
  stableFactor: number,
): Adjustment[] {
  const out: Adjustment[] = [];
  if (isStableAdjacent(p)) {
    out.push({
      kind: 'stablecoin_adjacent',
      factor: round4(stableFactor),
      reason: `Stablecoin-adjacent: the implied value is the governance/protocol value, not the pegged asset; stablecoin-adjacent comparables trade at ${stableFactor.toFixed(2)}x the global mcap/TVL median.`,
    });
  }
  if (hasParentToken(p)) {
    const word = p.name.match(DERIVATIVE_TOKEN_WORD)?.[0] ?? 'a derivative token';
    out.push({
      kind: 'parent_token_trades',
      factor: EDGE_PARENT_FACTOR,
      reason: `Name carries a derivative token (${word}): the parent token already trades, so a new token would be a claim on a slice of the network, not the network itself. Judgement factor ${EDGE_PARENT_FACTOR}x.`,
    });
  }
  if (isNoTokenByDesign(p)) {
    out.push({
      kind: 'no_token_by_design',
      factor: EDGE_NO_TOKEN_FACTOR,
      reason: `No token by design: a payments network on Bitcoin with no listing date on record; a token launch would contradict the design. Judgement factor ${EDGE_NO_TOKEN_FACTOR}x.`,
    });
  }
  if (hasRestakingQuestion(p)) {
    out.push({
      kind: 'restaking_token_question',
      factor: EDGE_RESTAKING_FACTOR,
      reason: `Restaking / collateral-market token question: value accrues first to the restaked or collateral asset, and it is open whether the protocol needs its own token at all. Judgement factor ${EDGE_RESTAKING_FACTOR}x.`,
    });
  }
  return out;
}

function flagBits(
  p: Proto,
  age: number | null,
  hasCatData: boolean,
  adjustments: Adjustment[],
): number {
  let bits = 0;
  if (isStableAdjacent(p)) bits |= 1;
  if (isNoTokenByDesign(p)) bits |= 2;
  if (age !== null && age < 90) bits |= 4;
  if (age !== null && age > 1095) bits |= 8;
  if (p.listed_at === null) bits |= 16;
  if (p.change_7d !== null && (p.change_7d > 100 || p.change_7d < -50)) bits |= 32;
  if (p.change_7d === null) bits |= 64;
  if (!hasCatData) bits |= 128;
  if (p.chains.length === 1) bits |= 256;
  if (adjustments.some((a) => a.kind === 'parent_token_trades')) bits |= 512;
  if (adjustments.some((a) => a.kind === 'restaking_token_question')) bits |= 1024;
  return bits;
}

// ------------------------------------------------------------------ scoring
interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  implied_value_usd: number;
  value_if_launches_usd: number;
  odds: number;
  p25_usd: number;
  p75_usd: number;
  p10_usd: number;
  p90_usd: number;
  verdict: Verdict;
  net_usd: number;
  net_per_hour_usd: number;
  token_status: 'pre-token';
  watchlist: boolean;
  model: {
    fitted_value_usd: number;
    category_effect: number;
    edge_factor: number;
    edge_kinds: string[];
    odds: number;
    age_days: number | null;
  };
  adjustments: Adjustment[];
  flags: string[];
  farm_steps: string[];
}

interface Built {
  rows: BoardRow[];
  live: Proto[];
  comparables: [string, number, number, number | null, number | null, number | null][];
  globalMedian: number;
  medianAge: number;
  excluded: [string, string, string][];
  cats: string[];
  noCategoryDataRows: number;
  fittedFormula: string;
  intercept: number;
  slope: number;
  termTable: TermResult[];
  heldOutMiss: number;
  flatBaselineMiss: number;
  flatLooMiss: number;
  looMiss: number;
  auc: AucEvidence;
  oddsWfBrier: { brier: number; baseBrier: number; baseRate: number; n: number };
  bootstrapRanks: [string, number, number, number][];
  snapshotSha256: string;
  residualQuantiles: { p10: number; p25: number; p75: number; p90: number };
  rangeHonesty: { p25_75: number; p10_90: number };
  oddsBuckets: OddsBucket[];
  baseRate: number;
  brierScore: number;
  baseBrier: number;
  ledger: {
    ranked: number;
    tokenTradesPriced: number;
    tokenRecordedNoCap: number;
    outByRule: number;
    total: number;
  };
  neverRankedGiants: [string, number, string, string][];
  verdictCounts: Record<Verdict, number>;
  stableFactor: number;
  nComparables: number;
  starterWfMiss: number;
  starterWfCuts: [number, number][];
  ablation: { survived: string[]; removed: string[] };
  quarantine: [string, number][];
  conformal: { p25_75_nominal: number; p25_75_empirical: number; p10_90_nominal: number; p10_90_empirical: number };
  edgeFactors: { kind: string; factor: number; basis: string; reason: string }[];
}

function scoreAll(snap: Snap, snapshotSha256: string): Built {
  // Clean comparables: a token-bearing protocol with a real market cap and
  // a real TVL. A recorded mcap of 0 (or -1) is missing data, not a zero.
  const clean = snap.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0,
  );
  const ratios = clean.map((p) => p.mcap_usd! / p.tvl_usd);
  const globalMedian = medianOf(ratios);
  // Categories with at least one token-bearing comparable in the snapshot.
  // This is a fact about the data, not about the fitted model: the flag
  // "no category comparables" must not fire for every row just because the
  // fitted model carries no category term.
  const catsWithData = new Set(clean.map((p) => p.category ?? 'Other'));

  // The median age of the dated comparables, for the protocols whose
  // listing date the snapshot does not record.
  const datedCleanAges = clean
    .map((p) => daysSince(snap.as_of, p.listed_at))
    .filter((a): a is number => a !== null);
  const imputedAge =
    datedCleanAges.length > 0
      ? Math.floor(medianOf(datedCleanAges))
      : 365;

  const toFitRow = (p: Proto): FitRow => {
    const age = daysSince(snap.as_of, p.listed_at);
    return {
      logTvl: Math.log(p.tvl_usd),
      logMcap: Math.log(p.mcap_usd ?? 1),
      logAge: Math.log((age ?? imputedAge) + 1),
      logChains: Math.log(Math.max(1, p.chains.length)),
      chg: clamp(p.change_7d ?? 0, -50, 100) / 100,
      cat: p.category ?? 'Other',
      ageDays: age,
      chgRaw: p.change_7d ?? 0,
      noise1: placeboNoise(p.slug, 'placebo1'),
      noise2: placeboNoise(p.slug, 'placebo2'),
    };
  };
  const fitRows = clean.map(toFitRow);
  // Dated comparables, oldest first: the walk-forward hold-out is the
  // newest tokens, the ones a launch radar would have to predict next.
  // daysSince grows with age (days from listing to the snapshot), so
  // oldest-first is DESCENDING daysSince — ascending here would train on
  // the newest tokens and test on the oldest, the reverse of this comment
  // (v3 did exactly that; v4 fixes it).
  const datedFit = clean
    .filter((p) => daysSince(snap.as_of, p.listed_at) !== null)
    .sort(
      (a, b) =>
        daysSince(snap.as_of, b.listed_at)! - daysSince(snap.as_of, a.listed_at)!,
    )
    .map(toFitRow);
  const datedRatios = clean
    .filter((p) => daysSince(snap.as_of, p.listed_at) !== null)
    .sort(
      (a, b) =>
        daysSince(snap.as_of, b.listed_at)! - daysSince(snap.as_of, a.listed_at)!,
    )
    .map((p) => p.mcap_usd! / p.tvl_usd);

  const terms = evaluateTerms(fitRows, datedFit, ratios, datedRatios);
  const finalModel = fitModel(fitRows, terms.base);
  // AUC evidence for the fitted model, on the term set the board uses.
  const auc = aucEvidence(fitRows, datedFit, terms.base);
  const intercept = finalModel.beta[0]!;
  const slope = finalModel.beta[1]!;
  const termParts = [`${round4(intercept)}`, `${round4(slope)} * log(tvl)`];
  if (terms.base.age) termParts.push(`${round4(finalModel.beta[2]!)} * log(1 + age_days)`);
  if (terms.base.chains) termParts.push(`${round4(finalModel.beta[terms.base.age ? 3 : 2]!)} * log(chains)`);
  if (terms.base.chg) {
    const idx = 2 + (terms.base.age ? 1 : 0) + (terms.base.chains ? 1 : 0);
    termParts.push(`${round4(finalModel.beta[idx]!)} * change_7d`);
  }
  if (terms.base.cat) termParts.push('cat_effect[category]');
  const fittedFormula = `log(mcap_usd) = ${termParts.join(' + ')}`;

  // Residual distribution of the final model on the comparables: the
  // per-row P10–P90 ranges come from here, not from a guess.
  const residuals = fitRows.map((r) => r.logMcap - predictLog(finalModel, r));
  const residualQuantiles = {
    p10: round4(percentileOf(residuals, 0.1)),
    p25: round4(percentileOf(residuals, 0.25)),
    p75: round4(percentileOf(residuals, 0.75)),
    p90: round4(percentileOf(residuals, 0.9)),
  };

  // Range honesty on the newest-quartile walk-forward hold-out: the
  // share of later-listed caps that land inside the P25–P75 / P10–P90
  // bands the training residuals imply.
  const wfCut = Math.floor(datedFit.length * 0.75);
  const wfTrain = datedFit.slice(0, wfCut);
  const wfTest = datedFit.slice(wfCut);
  const wfModel = fitModel(wfTrain, terms.base);
  const wfResids = wfTrain.map((r) => r.logMcap - predictLog(wfModel, r));
  const q25 = percentileOf(wfResids, 0.25);
  const q75 = percentileOf(wfResids, 0.75);
  const q10 = percentileOf(wfResids, 0.1);
  const q90 = percentileOf(wfResids, 0.9);
  const rangeHonesty = {
    p25_75: round4(
      wfTest.filter((r) => {
        const e = r.logMcap - predictLog(wfModel, r);
        return e >= q25 && e <= q75;
      }).length / wfTest.length,
    ),
    p10_90: round4(
      wfTest.filter((r) => {
        const e = r.logMcap - predictLog(wfModel, r);
        return e >= q10 && e <= q90;
      }).length / wfTest.length,
    ),
  };

  // Token-odds model from the dated peers, Brier-scored.
  const datedPeers = snap.protocols
    .map((p) => ({ age: daysSince(snap.as_of, p.listed_at), token: !recordsNoToken(p) }))
    .filter((d): d is { age: number; token: boolean } => d.age !== null);
  const { buckets: oddsTable, baseRate } = oddsBuckets(datedPeers);
  const { brier, baseBrier } = oddsBrier(datedPeers);
  const oddsWf = oddsWfBrier(datedPeers);

  // Stablecoin-adjacent factor, from the snapshot: the median mcap/TVL
  // of stablecoin-adjacent comparables over the global median.
  const stableRatios = clean
    .filter((p) => isStableAdjacent(p))
    .map((p) => p.mcap_usd! / p.tvl_usd);
  const stableFactor =
    stableRatios.length > 0
      ? clamp(medianOf(stableRatios) / globalMedian, EDGE_STABLE_LOW, EDGE_STABLE_HIGH)
      : 0.5;

  const candidates = snap.protocols.filter(isCandidate);
  const watchSet = new Set(snap.watchlist);
  // The median age of the candidates themselves, floored to whole days.
  const knownAges = candidates
    .map((p) => daysSince(snap.as_of, p.listed_at))
    .filter((a): a is number => a !== null);
  const medianAge =
    knownAges.length > 0 ? Math.floor(medianOf(knownAges)) : 365;

  interface Scored {
    p: Proto;
    age: number | null;
    fitted: number;
    catEffect: number;
    hasCatData: boolean;
    adjustments: Adjustment[];
    edgeFactor: number;
    valueIfLaunches: number;
    odds: number;
    implied: number;
    bits: number;
  }
  const scored: Scored[] = candidates.map((p) => {
    const age = daysSince(snap.as_of, p.listed_at);
    const fitRow = toFitRow(p);
    const fitted = Math.exp(predictLog(finalModel, fitRow));
    const catLogEffect = finalModel.catEff.get(p.category ?? 'Other');
    const hasCatData = catsWithData.has(p.category ?? 'Other');
    const catEffect = Math.exp(catLogEffect ?? 0);
    const adjustments = edgeAdjustments(p, stableFactor);
    const edgeFactor = adjustments.reduce((s, a) => s * a.factor, 1);
    const valueIfLaunches = Math.max(1, Math.round(fitted * edgeFactor));
    const odds = oddsForAge(age, oddsTable, baseRate);
    const implied = clamp(
      Math.round(valueIfLaunches * odds),
      IMPLIED_LOW,
      IMPLIED_HIGH,
    );
    return {
      p,
      age,
      fitted,
      catEffect,
      hasCatData,
      adjustments,
      edgeFactor,
      valueIfLaunches,
      odds,
      implied,
      bits: flagBits(p, age, hasCatData, adjustments),
    };
  });
  // Implied value down, slug up: the tie-break is part of the model.
  scored.sort(
    (a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1),
  );

  const verdictCounts: Record<Verdict, number> = {
    FARM: 0,
    MARGINAL: 0,
    THIN: 0,
    SKIP: 0,
  };
  const rows: BoardRow[] = scored.map((s, i) => {
    const farm = farmPlan(s.p, s.age, s.implied);
    verdictCounts[farm.verdict]++;
    const range = (q: number): number =>
      clamp(Math.round(s.implied * Math.exp(q)), IMPLIED_LOW, IMPLIED_HIGH);
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      age_days: s.age,
      implied_value_usd: s.implied,
      value_if_launches_usd: s.valueIfLaunches,
      odds: round4(s.odds),
      p25_usd: range(residualQuantiles.p25),
      p75_usd: range(residualQuantiles.p75),
      p10_usd: range(residualQuantiles.p10),
      p90_usd: range(residualQuantiles.p90),
      verdict: farm.verdict,
      net_usd: farm.netUsd,
      net_per_hour_usd: farm.netPerHourUsd,
      token_status: 'pre-token',
      watchlist: watchSet.has(s.p.slug),
      model: {
        fitted_value_usd: Math.round(s.fitted),
        category_effect: round4(s.catEffect),
        edge_factor: round4(s.edgeFactor),
        edge_kinds: s.adjustments.map((a) => a.kind),
        odds: round4(s.odds),
        age_days: s.age,
      },
      adjustments: s.adjustments,
      flags: FLAG_NAMES.filter(([bit]) => (s.bits & bit) !== 0).map(
        ([, name]) => name,
      ),
      farm_steps: farm.steps,
    };
  });

  // Bootstrap rank ranges for the top 10 rows (200 refits; the fitted
  // curve is the only thing resampled — odds and edge factors stay fixed).
  const bootstrapRanks = bootstrapTopRanks(
    fitRows,
    terms.base,
    scored.map((s, i) => ({
      slug: s.p.slug,
      rank: i + 1,
      fitRow: toFitRow(s.p),
      odds: s.odds,
      edge: s.edgeFactor,
    })),
  );

  // Live-token protocols, set aside: market cap is a fact, not a model.
  const live = snap.protocols
    .filter((p) => !recordsNoToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, LIVE_ROWS);

  // Rankable but not candidates, with the field that left each one out.
  const excluded: [string, string, string][] = snap.protocols
    .filter((p) => recordsNoToken(p) && p.category !== 'CEX' && !VERSIONED_NAME.test(p.name) && !isCandidate(p))
    .map((p) => [p.slug, p.name, exclusionReason(p)] as [string, string, string])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const cats = [...new Set(rows.map((r) => r.category ?? 'Other'))].sort();

  // Comparables table for the dashboard: only categories the board
  // actually uses, plus the global row. Each row: category, n, median
  // mcap/TVL, the shrunk log category effect the model uses (null when
  // the category has no token-bearing comparables at all), p25, p75
  // (null below n = 5, as before).
  const byCat = new Map<string, number[]>();
  for (const p of clean) {
    const key = p.category ?? 'Other';
    const list = byCat.get(key) ?? [];
    list.push(p.mcap_usd! / p.tvl_usd);
    byCat.set(key, list);
  }
  const boardCats = new Set(cats);
  const comparables: [string, number, number, number | null, number | null, number | null][] = [...byCat.entries()]
    .filter(([cat]) => boardCats.has(cat))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([cat, ratiosCat]) => {
      const med = medianOf(ratiosCat);
      const eff = finalModel.catEff.get(cat);
      const p25 =
        ratiosCat.length >= 5 ? round4(percentileOf(ratiosCat, 0.25)) : null;
      const p75 =
        ratiosCat.length >= 5 ? round4(percentileOf(ratiosCat, 0.75)) : null;
      return [cat, ratiosCat.length, med, eff === undefined ? null : round4(eff), p25, p75] as [
        string,
        number,
        number,
        number | null,
        number | null,
        number | null,
      ];
    });
  comparables.push([
    'Global (fallback)',
    clean.length,
    globalMedian,
    0,
    round4(percentileOf(ratios, 0.25)),
    round4(percentileOf(ratios, 0.75)),
  ]);

  // Ledger: every one of the 758 protocols lands in exactly one bucket.
  const tokenTradesPriced = snap.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0,
  ).length;
  const tokenRecordedNoCap = snap.protocols.filter(
    (p) => !recordsNoToken(p) && !(p.mcap_usd !== null && p.mcap_usd > 0),
  ).length;
  const outByRule =
    snap.protocols.length - rows.length - tokenTradesPriced - tokenRecordedNoCap;
  if (outByRule < 0) {
    throw new Error('ledger does not sum to the protocol count');
  }
  const ledger = {
    ranked: rows.length,
    tokenTradesPriced,
    tokenRecordedNoCap,
    outByRule,
    total: snap.protocols.length,
  };

  // The biggest protocols the board never ranks, with the reason each
  // one is out — the cover's honesty check.
  const neverRankedGiants: [string, number, string, string][] = snap.protocols
    .filter((p) => recordsNoToken(p) && !isCandidate(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, NEVER_RANKED_GIANTS)
    .map((p) => [p.name, p.tvl_usd, p.category ?? 'Other', exclusionReason(p)] as [string, number, string, string]);

  const noCategoryDataRows = rows.filter(
    (r) => !catsWithData.has(r.category ?? 'Other'),
  ).length;

  // G3 ablation tally: which pieces survive removal, re-scored on the
  // same held-out splits. The size curve survives when it beats the flat
  // multiple on both splits (the term table's own kept flag); the odds
  // model survives when its walk-forward Brier beats the base rate.
  // Every tested term that failed the gate is listed as removed.
  const ablationSurvived: string[] = [];
  const ablationRemoved: string[] = [];
  if (terms.results[0]!.kept) ablationSurvived.push('size curve (logTVL)');
  else ablationRemoved.push('size curve (logTVL)');
  if (oddsWf.brier < oddsWf.baseBrier) ablationSurvived.push('odds model (age buckets)');
  else ablationRemoved.push('odds model (age buckets)');
  for (const t of terms.results) {
    if (t.term === 'logTVL') continue;
    if (t.kept) ablationSurvived.push(t.term);
    else ablationRemoved.push(t.term);
  }
  const ablation = { survived: ablationSurvived, removed: ablationRemoved };

  // G6 quarantine: every out-by-rule protocol under the named rule that
  // holds it. The counts must sum to the ledger's out-by-rule group.
  const quarantineMap = new Map<string, number>();
  for (const p of snap.protocols) {
    if (!recordsNoToken(p) || isCandidate(p)) continue;
    const reason =
      p.category === 'CEX'
        ? 'CEX (exchange)'
        : VERSIONED_NAME.test(p.name)
          ? 'versioned product name'
          : exclusionReason(p);
    quarantineMap.set(reason, (quarantineMap.get(reason) ?? 0) + 1);
  }
  const quarantine: [string, number][] = [...quarantineMap.entries()].sort(
    (a, b) => b[1] - a[1],
  );
  const quarantineSum = quarantine.reduce((s, [, n]) => s + n, 0);
  if (quarantineSum !== outByRule) {
    throw new Error(`quarantine counts ${quarantineSum} but the ledger holds ${outByRule} out by rule`);
  }

  // G5 conformal bands: the residual-quantile ranges as conformal-style
  // intervals — nominal coverage against the empirical coverage the
  // newest-quartile hold-out actually saw.
  const conformal = {
    p25_75_nominal: 0.5,
    p25_75_empirical: rangeHonesty.p25_75,
    p10_90_nominal: 0.8,
    p10_90_empirical: rangeHonesty.p10_90,
  };

  return {
    rows,
    live,
    comparables,
    globalMedian,
    medianAge,
    excluded,
    cats,
    noCategoryDataRows,
    fittedFormula,
    intercept,
    slope,
    termTable: terms.results,
    heldOutMiss: round4(terms.baseWf),
    flatBaselineMiss: round4(terms.flatWf),
    flatLooMiss: round4(terms.flatLoo),
    looMiss: round4(terms.baseLoo),
    auc,
    oddsWfBrier: oddsWf,
    bootstrapRanks,
    snapshotSha256,
    residualQuantiles,
    rangeHonesty,
    oddsBuckets: oddsTable,
    baseRate: round4(baseRate),
    brierScore: round4(brier),
    baseBrier: round4(baseBrier),
    ledger,
    neverRankedGiants,
    verdictCounts,
    stableFactor: round4(stableFactor),
    nComparables: clean.length,
    starterWfMiss: round4(terms.starterWf),
    starterWfCuts: terms.starterWfCuts,
    ablation,
    quarantine,
    conformal,
    edgeFactors: [
      {
        kind: 'stablecoin_adjacent',
        factor: round4(stableFactor),
        basis: 'data',
        reason: 'median mcap/TVL of stablecoin-adjacent comparables over the global median',
      },
      {
        kind: 'parent_token_trades',
        factor: EDGE_PARENT_FACTOR,
        basis: 'judgement',
        reason: 'a derivative token means the parent token already trades',
      },
      {
        kind: 'no_token_by_design',
        factor: EDGE_NO_TOKEN_FACTOR,
        basis: 'judgement',
        reason: 'a token launch would contradict the protocol design',
      },
      {
        kind: 'restaking_token_question',
        factor: EDGE_RESTAKING_FACTOR,
        basis: 'judgement',
        reason: 'value accrues first to the restaked or collateral asset',
      },
    ],
  };
}

// ------------------------------------------------------------------ data.js
// One compact script beside the dashboard. Row layout (index -> field):
// 0 rank, 1 slug, 2 name, 3 category index, 4 first chain, 5 tvl_usd,
// 6 change_7d, 7 age_days, 8 implied_value_usd, 9 value_if_launches_usd,
// 10 odds, 11 p25_usd, 12 p75_usd, 13 p10_usd, 14 p90_usd, 15 verdict,
// 16 net_usd, 17 net_per_hour_usd, 18 category effect (multiplier),
// 19 edge factor (multiplier), 20 flag bits, 21 farm_steps.
function dataScript(
  snap: Snap,
  built: Built,
): string {
  const catIdx = new Map(built.cats.map((c, i) => [c, i]));
  const rows = built.rows.map((r) => [
    r.rank,
    r.slug,
    r.name,
    catIdx.get(r.category ?? 'Other') ?? 0,
    r.chains.length > 0 ? r.chains[0] : null,
    r.tvl_usd,
    r.change_7d,
    r.age_days,
    r.implied_value_usd,
    r.value_if_launches_usd,
    r.odds,
    r.p25_usd,
    r.p75_usd,
    r.p10_usd,
    r.p90_usd,
    r.verdict,
    r.net_usd,
    r.net_per_hour_usd,
    r.model.category_effect,
    r.model.edge_factor,
    FLAG_NAMES.filter(([bit, name]) => r.flags.includes(name)).reduce(
      (acc, [bit]) => acc | bit,
      0,
    ),
    r.farm_steps,
  ]);
  const live = built.live.map((p) => [
    p.slug,
    p.name,
    p.category ?? 'Other',
    p.chains.length > 0 ? p.chains[0] : null,
    p.tvl_usd,
    p.change_7d,
    p.mcap_usd,
  ]);
  const payload = {
    v: 3,
    as_of: snap.as_of,
    snapshot_sha256: built.snapshotSha256,
    floor_usd: snap.floor_usd,
    model_version: MODEL_VERSION,
    fittedFormula: built.fittedFormula,
    fit: {
      intercept: round4(built.intercept),
      slope: round4(built.slope),
      shrink_k: SHRINK_K,
      shrink_cap: SHRINK_CAP,
      n_comparables: built.nComparables,
      loo_miss: built.looMiss,
      held_out_miss: built.heldOutMiss,
      flat_loo_miss: built.flatLooMiss,
      flat_held_out_miss: built.flatBaselineMiss,
      residual_quantiles_log: built.residualQuantiles,
      range_honesty: built.rangeHonesty,
      auc: built.auc,
      starter_held_out_miss: built.starterWfMiss,
      starter_wf_cuts: built.starterWfCuts,
      conformal: built.conformal,
    },
    termTable: built.termTable,
    ablation: built.ablation,
    quarantine: built.quarantine,
    bootstrapRanks: built.bootstrapRanks,
    odds: {
      baseRate: built.baseRate,
      brierScore: built.brierScore,
      baseBrier: built.baseBrier,
      wfBrier: built.oddsWfBrier.brier,
      wfBaseBrier: built.oddsWfBrier.baseBrier,
      wfBaseRate: built.oddsWfBrier.baseRate,
      wfN: built.oddsWfBrier.n,
      shrink_k: ODDS_SHRINK_K,
      buckets: built.oddsBuckets.map((b) => [
        b.lo,
        Number.isFinite(b.hi) ? b.hi : null,
        b.n,
        b.raw,
        b.shrunk,
      ]),
    },
    edgeFactors: built.edgeFactors,
    ledger: built.ledger,
    neverRankedGiants: built.neverRankedGiants,
    verdictCounts: built.verdictCounts,
    farmAssumptions: {
      airdrop_pool_share: AIRDROP_POOL,
      assumed_farmers: EST_FARMERS,
      hours_per_row: round2(FARM_HOURS),
    },
    model: {
      global_median: built.globalMedian,
      stable_factor: built.stableFactor,
      unknown_age_days: built.medianAge,
    },
    watchlist_size: snap.watchlist.length,
    board_size: built.rows.length,
    early_size: built.rows.filter((r) => !r.watchlist).length,
    live_size: live.length,
    excluded_size: built.excluded.length,
    excluded_big: built.excluded.filter(
      (e) =>
        (snap.protocols.find((p) => p.slug === e[0])?.tvl_usd ?? 0) >=
        snap.floor_usd,
    ).length,
    fallback_rows: built.noCategoryDataRows,
    category_rows: built.rows.length - built.noCategoryDataRows,
    watchlist: snap.watchlist,
    cats: built.cats,
    comparables: built.comparables,
    rows,
    live,
    excluded: built.excluded,
  };
  // Escape < and > in the JSON so a string in the payload can never close
  // the <script> element that loads data.js (</script> must not occur).
  return `// Radar Senja data (model ${MODEL_VERSION}). Row layout: [rank, slug, name, catIdx, chain, tvl, change_7d, age, implied, valueIfLaunches, odds, p25, p75, p10, p90, verdict, net, netPerHour, catEffect, edgeFactor, bits, farmSteps].\nwindow.RADAR=${JSON.stringify(payload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')};\n`;
}

// ------------------------------------------------------------------ checks
function boardProblem(rows: BoardRow[], snap: Snap): string | null {
  const have = new Set(rows.map((r) => r.slug));
  const missing = snap.watchlist.filter((s) => !have.has(s));
  if (missing.length > 0) return `board misses watchlist: ${missing.slice(0, 5).join(', ')}`;
  const ranks = rows.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) {
    if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  }
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) {
      return `row ${i + 1} outranks row ${i} on implied value`;
    }
  }
  if (rows.length >= 2 && rows[0]!.implied_value_usd === rows[rows.length - 1]!.implied_value_usd) {
    return 'every row shares one implied value';
  }
  for (const r of rows) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) {
      return `${r.slug} has ${r.farm_steps.length} farm steps`;
    }
    for (const s of r.farm_steps) {
      if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
      if (!s.includes('Cost:') || !s.includes('Time:')) return `${r.slug} has a farm step without Cost and Time`;
      if (!/^Day \d+:/.test(s)) return `${r.slug} has a farm step without a day number`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (!Number.isSafeInteger(r.value_if_launches_usd) || r.value_if_launches_usd < r.implied_value_usd) {
      return `${r.slug} has value_if_launches ${r.value_if_launches_usd} below implied ${r.implied_value_usd}`;
    }
    if (!(r.odds > 0 && r.odds <= 1)) return `${r.slug} has odds ${r.odds}`;
    if (!(r.p10_usd <= r.p25_usd && r.p25_usd <= r.implied_value_usd && r.implied_value_usd <= r.p75_usd && r.p75_usd <= r.p90_usd)) {
      return `${r.slug} has an unordered range`;
    }
    if (!['FARM', 'MARGINAL', 'THIN', 'SKIP'].includes(r.verdict)) {
      return `${r.slug} has verdict ${r.verdict}`;
    }
    if (!Number.isFinite(r.net_usd) || !Number.isFinite(r.net_per_hour_usd)) {
      return `${r.slug} has a non-finite farm net`;
    }
    if (!Array.isArray(r.flags)) return `${r.slug} has no flags array`;
  }
  return null;
}

// ------------------------------------------------------------------ main
function opt(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

function copyPlainFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const inputArg = opt('input', '/input');
const inputFile = inputArg.endsWith('.json')
  ? inputArg
  : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(
    `token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`,
  );
  process.exit(2);
}
const out = opt('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const inputBytes = readFileSync(inputFile);
const snapshotSha256 = createHash('sha256')
  .update(inputBytes)
  .digest('hex');
const snap = readSnapshot(inputBytes.toString('utf8'));
const built = scoreAll(snap, snapshotSha256);
const problem = boardProblem(built.rows, snap);
if (problem !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${problem}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: built.rows })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(snap, built));
copyPlainFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyPlainFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(
    `token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`,
  );
  process.exit(1);
}
for (const name of shots) {
  if (!PLAIN_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a plain name, 1 to 128 characters\n`);
    process.exit(1);
  }
}
writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, {
    text_max_bytes: TEXT_CAP,
    screenshots: SHOT_CAP,
    dashboard: DASH_CAP,
  }),
);

process.stdout.write(
  `token radar: ${snap.protocols.length} protocols, ${snap.watchlist.length} on the watchlist, ${built.rows.length} rows scored (${built.rows.length - snap.watchlist.length} early, ${built.live.length} live set aside, ${built.excluded.length} excluded)\n` +
    `token radar: fitted ${built.fittedFormula}\n` +
    `token radar: LOO miss x${built.looMiss} (flat x${built.flatLooMiss}), walk-forward miss x${built.heldOutMiss} (flat x${built.flatBaselineMiss}); range honesty P25-P75 ${built.rangeHonesty.p25_75}, P10-P90 ${built.rangeHonesty.p10_90}\n` +
    `token radar: AUC in-sample level ${built.auc.inLevel} / ratio ${built.auc.inRatio}, walk-forward level ${built.auc.wfLevel} / ratio ${built.auc.wfRatio} (n=${built.auc.wfN}, 90% CI ${built.auc.wfRatioCi[0]}-${built.auc.wfRatioCi[1]}), random level ${built.auc.randLevel} / ratio ${built.auc.randRatio} (n=${built.auc.randN}); odds walk-forward Brier ${built.oddsWfBrier.brier} (base ${built.oddsWfBrier.baseBrier}, n=${built.oddsWfBrier.n}); snapshot sha256 ${snapshotSha256.slice(0, 12)}\n` +
    `token radar: odds base rate ${built.baseRate}, Brier ${built.brierScore} (base ${built.baseBrier}); ledger ranked ${built.ledger.ranked} / priced ${built.ledger.tokenTradesPriced} / recorded-no-cap ${built.ledger.tokenRecordedNoCap} / out-by-rule ${built.ledger.outByRule} = ${built.ledger.total}\n` +
    `token radar: verdicts FARM ${built.verdictCounts.FARM}, MARGINAL ${built.verdictCounts.MARGINAL}, THIN ${built.verdictCounts.THIN}, SKIP ${built.verdictCounts.SKIP}; no-category-data rows ${built.noCategoryDataRows}\n` +
    `token radar: starter walk-forward miss x${built.starterWfMiss}; placebos ${built.termTable.filter((t) => t.term.startsWith('placebo')).map((t) => `${t.term} LOO x${t.loo} WF x${t.wf} kept=${t.kept}`).join('; ')}; ablation survives ${built.ablation.survived.length} (${built.ablation.survived.join(', ')}) / removed ${built.ablation.removed.length}; quarantine ${built.quarantine.map(([r, n]) => `${r}: ${n}`).join(', ')}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')}, ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
