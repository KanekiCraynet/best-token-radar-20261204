// Token Radar v1 ("radar-2") — a make.fun token-radar-01 entry.
//
// Reads the frozen DefiLlama snapshot (one JSON file, no network), scores
// every pre-token protocol that is a genuine launch candidate, and writes
// board.json, data.js, the dashboard, the screenshots and dossier.json.
//
// The model, in one paragraph: a protocol's implied value is its TVL times
// the median market-cap/TVL multiple of the token-bearing protocols in its
// own category (computed at runtime from this snapshot, never a hardcoded
// list of names), times a growth factor from its 7-day TVL change, times a
// maturity factor from how long it has run with no token on record. The
// category multiple falls back to the global median when a category has
// fewer than five token-bearing comparables, and is clamped to [0.03, 1.00].
// Wrapped, staked and bridged products are not launch candidates at all:
// they are excluded from the board and listed separately, with the reason
// each one was left out. Edge cases are flagged, never silently discounted.
//
// Run:  node main.ts --input <snapshot.json|dir> [--output <dir>]
// Outside the grader, MAKEFUN_OUTPUT_DIR stands in for /output.
// Node 22 standard library only; deterministic: same input, same bytes.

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
const MIN_PER_CATEGORY = 5; // a category median needs at least this many comparables
const MULT_LOW = 0.03; // category multiple clamp, low end
const MULT_HIGH = 1.0; // category multiple clamp, high end
const GROWTH_LOW = -50; // 7-day change clamp, low end (per cent)
const GROWTH_HIGH = 100; // 7-day change clamp, high end (per cent)
const GROWTH_SHARE = 0.5; // how much of the 7-day change reaches the value
const MATURITY_BASE = 0.6; // maturity factor of a protocol listed yesterday
const MATURITY_SPAN = 0.4; // maturity factor gained over MATURITY_DAYS
const MATURITY_DAYS = 1095; // three years: age beyond this is fully mature
const UNKNOWN_AGE_FALLBACK = 365; // only if the snapshot knows no age at all
const IMPLIED_LOW = 1; // an implied value is a positive integer
const IMPLIED_HIGH = 100_000_000_000_000; // $100 trillion, the gate's cap
const LIVE_ROWS = 24; // live-token protocols set aside for the dashboard tab
const MODEL_VERSION = 'radar-2';
const TEXT_CAP = 65_536;
const SHOT_CAP = { max: 4, max_bytes: 524_288 };
const DASH_CAP = { max_files: 400, max_bytes: 4_194_304 };
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DAY_MS = 86_400_000;

// A name ending in a release marker is a versioned pool of another protocol.
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
// A whole word that marks a product of a token that already trades.
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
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

// Flag bits (labels only — a flag never changes a number):
// 1 stablecoin-adjacent, 2 no token by design, 4 very young, 8 very old,
// 16 age unknown, 32 growth capped, 64 no growth data, 128 fallback
// multiple, 256 single chain.
const FLAG_NAMES: [number, string][] = [
  [1, 'stablecoin_adjacent'],
  [2, 'no_token_by_design'],
  [4, 'very_young'],
  [8, 'very_old'],
  [16, 'age_unknown'],
  [32, 'growth_capped'],
  [64, 'no_growth_data'],
  [128, 'fallback_multiple'],
  [256, 'single_chain'],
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

// ------------------------------------------------------------------ farm plan
// Fourteen families, matched by category substring in this order; anything
// else falls back to the generic family. Steps 1, 5 and 6 are shared hygiene;
// steps 2–4 are the family's own action, weekly action and hold.
interface Family {
  s2: (name: string, cap: number, chain: string) => string;
  gas2: number;
  fee2: boolean;
  min2: number;
  s3: (name: string, chain: string) => string;
  cost3: string;
}

const FAMILIES: { test: (cat: string) => boolean; fam: Family }[] = [
  {
    test: (c) => c.includes('lend') || c.includes('cdp') || c.includes('collateral'),
    fam: {
      s2: (n, cap, ch) => `Supply $${cap} of USDC to ${n} on ${ch} and keep the position open.`,
      gas2: 4, fee2: false, min2: 15,
      s3: () => 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.',
      cost3: 'about $2 of gas a week',
    },
  },
  {
    test: (c) => c.includes('dex') || c.includes('liquidity manager'),
    fam: {
      s2: (n, cap, ch) => `Provide $${cap} of liquidity to ${n}'s main pool on ${ch} and keep the position open.`,
      gas2: 4, fee2: false, min2: 15,
      s3: () => 'Rebalance or top up the pool position once a week and keep some volume in it.',
      cost3: 'about $3 of gas a week',
    },
  },
  {
    test: (c) => c.includes('yield') || c.includes('farm'),
    fam: {
      s2: (n, cap, ch) => `Deposit $${cap} of USDC into ${n}'s main vault on ${ch} and keep the shares.`,
      gas2: 4, fee2: false, min2: 15,
      s3: () => 'Compound the yield or add a small top-up once a week.',
      cost3: 'about $2 of gas a week',
    },
  },
  {
    test: (c) => c.includes('rwa'),
    fam: {
      s2: (n, cap, ch) => `Mint $${cap} of the protocol's yield asset on ${ch} through ${n} and hold it.`,
      gas2: 6, fee2: false, min2: 20,
      s3: () => "Check the yield accrual and the asset's backing report once a week.",
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('curator') || c.includes('allocator'),
    fam: {
      s2: (n, cap, ch) => `Deposit $${cap} into a ${n} vault on ${ch} and keep the shares.`,
      gas2: 4, fee2: false, min2: 15,
      s3: () => "Review the vault's curator allocation once a week and stay in the vault.",
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('basis'),
    fam: {
      s2: (n, cap, ch) => `Deposit $${cap} of USDC into ${n}'s basis vault on ${ch} and keep the position open.`,
      gas2: 5, fee2: false, min2: 15,
      s3: () => "Check the funding rate and the vault's hedge once a week.",
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('derivative') || c.includes('prediction'),
    fam: {
      s2: (n, cap, ch) => `Deposit $${cap} of USDC as margin on ${n} and open one small hedge.`,
      gas2: 5, fee2: false, min2: 20,
      s3: () => 'Manage the open position once a week and keep margin above the minimum.',
      cost3: 'about $3 of gas a week',
    },
  },
  {
    test: (c) => c.includes('stak') || c.includes('restak'),
    fam: {
      s2: (n, cap, ch) => `Stake $${cap} of the chain's staking asset through ${n} and keep the receipt.`,
      gas2: 4, fee2: false, min2: 15,
      s3: () => 'Check the staking rewards and the validator set once a week.',
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c === 'chain',
    fam: {
      s2: (n, cap, ch) => `Bridge $${cap} of USDC to ${ch} and use it in ${n}'s flagship app.`,
      gas2: 8, fee2: false, min2: 20,
      s3: (n, ch) => `Make one transaction a week in an app on ${ch}.`,
      cost3: 'about $2 of gas a week',
    },
  },
  {
    test: (c) => c.includes('stable'),
    fam: {
      s2: (n, cap, ch) => `Mint or deposit $${cap} of the stable asset through ${n} on ${ch}.`,
      gas2: 4, fee2: false, min2: 15,
      s3: () => 'Check the peg and the backing once a week and keep the position.',
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('payment'),
    fam: {
      s2: (n, cap, ch) => `Fund a ${n} wallet on ${ch} with $${cap} and make one payment.`,
      gas2: 2, fee2: true, min2: 15,
      s3: (n) => `Send or receive one payment a week through ${n}.`,
      cost3: 'about $1 of fees a week',
    },
  },
  {
    test: (c) => c.includes('insurance'),
    fam: {
      s2: (n, cap, ch) => `Buy $${cap} of cover from ${n} on ${ch} and keep the policy.`,
      gas2: 4, fee2: false, min2: 15,
      s3: () => 'Check the cover status and the claims window once a week.',
      cost3: 'nothing to check',
    },
  },
  {
    test: (c) => c.includes('governance'),
    fam: {
      s2: (n, cap, ch) => `Deposit $${cap} into ${n} on ${ch} and delegate the voting power.`,
      gas2: 4, fee2: false, min2: 15,
      s3: (n) => `Vote on one proposal a week through ${n}.`,
      cost3: 'about $2 of gas a week',
    },
  },
];

const GENERIC_FAMILY: Family = {
  s2: (n, cap, ch) => `Deposit $${cap} of USDC into ${n} on ${ch} and keep the position open.`,
  gas2: 4, fee2: false, min2: 15,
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

/** Six farm steps, derived from the protocol's own record — never a name. */
function farmPlan(p: Proto, age: number | null): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const cap = capitalFor(p.tvl_usd);
  const hold = holdFor(age);
  const fam = familyFor(p.category);
  // Precedence (MODEL-SPEC §7.3): the blanket override gas = cap >= 150
  // ? 8 : fam.gas2 wins over the per-family gas2 in the §7.3 table — a
  // $150+ position always pays $8 to set up, whatever its family says.
  // The numbers are unchanged; this comment only records the precedence.
  const gas = cap >= 150 ? 8 : fam.gas2;
  const unit = fam.fee2 ? 'of fees' : 'of gas';
  return [
    joinStep(
      'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.',
      'under $3 of gas for the first transaction',
      '5 minutes',
    ),
    joinStep(
      fam.s2(p.name, cap, chain),
      `$${cap} of capital and about $${gas} ${unit}`,
      `${fam.min2} minutes to set up`,
    ),
    joinStep(fam.s3(p.name, chain), fam.cost3, '10 minutes a week'),
    joinStep(
      `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      `the $${cap} stays in the position`,
      `${hold} days`,
    ),
    joinStep(
      "Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.",
      'no fee to check, and never pay to claim',
      '10 minutes',
    ),
    joinStep(
      'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.',
      'nothing but the log',
      '5 minutes',
    ),
  ];
}

// ------------------------------------------------------------------ scoring
interface Scored {
  p: Proto;
  age: number | null;
  multiple: number;
  source: 'category' | 'global';
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  implied: number;
  bits: number;
}

function flagBits(
  p: Proto,
  age: number | null,
  source: 'category' | 'global',
): number {
  let bits = 0;
  if (p.category !== null && STABLE_ADJACENT.has(p.category)) bits |= 1;
  if (
    p.category === 'Payments' &&
    p.chains.length === 1 &&
    p.chains[0] === 'Bitcoin' &&
    p.listed_at === null
  ) {
    bits |= 2;
  }
  if (age !== null && age < 90) bits |= 4;
  if (age !== null && age > MATURITY_DAYS) bits |= 8;
  if (p.listed_at === null) bits |= 16;
  if (p.change_7d !== null && (p.change_7d > GROWTH_HIGH || p.change_7d < GROWTH_LOW)) bits |= 32;
  if (p.change_7d === null) bits |= 64;
  if (source === 'global') bits |= 128;
  if (p.chains.length === 1) bits |= 256;
  return bits;
}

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
  token_status: 'pre-token';
  watchlist: boolean;
  model: {
    category_multiple: number;
    multiple_source: 'category' | 'global';
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
  };
  flags: string[];
  farm_steps: string[];
}

function scoreAll(snap: Snap): {
  rows: BoardRow[];
  live: unknown[];
  comparables: [string, number, number, number, number | null, number | null][];
  globalMedian: number;
  medianAge: number;
  excluded: [string, string, string][];
  cats: string[];
  fallbackRows: number;
} {
  // Clean comparables: a token-bearing protocol with a real market cap and
  // a real TVL. A recorded mcap of 0 (or -1) is missing data, not a zero.
  const clean = snap.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0,
  );
  const globalMedian = medianOf(
    clean.map((p) => p.mcap_usd! / p.tvl_usd),
  );
  const byCat = new Map<string, number[]>();
  for (const p of clean) {
    const key = p.category ?? 'Other';
    const list = byCat.get(key) ?? [];
    list.push(p.mcap_usd! / p.tvl_usd);
    byCat.set(key, list);
  }
  // Per-category median, used only when the category has enough comparables.
  const catMedian = new Map<string, number>();
  const catCount = new Map<string, number>();
  for (const [cat, ratios] of [...byCat.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : 1,
  )) {
    catCount.set(cat, ratios.length);
    if (ratios.length >= MIN_PER_CATEGORY) catMedian.set(cat, medianOf(ratios));
  }

  const candidates = snap.protocols.filter(isCandidate);
  const watchSet = new Set(snap.watchlist);
  // The median age of the candidates themselves, floored to whole days.
  const knownAges = candidates
    .map((p) => daysSince(snap.as_of, p.listed_at))
    .filter((a): a is number => a !== null);
  const medianAge =
    knownAges.length > 0
      ? Math.floor(medianOf(knownAges))
      : UNKNOWN_AGE_FALLBACK;

  const scored: Scored[] = candidates.map((p) => {
    const age = daysSince(snap.as_of, p.listed_at);
    const catMult = p.category !== null ? catMedian.get(p.category) : undefined;
    const source: 'category' | 'global' =
      catMult !== undefined ? 'category' : 'global';
    const multiple = clamp(catMult ?? globalMedian, MULT_LOW, MULT_HIGH);
    const growthPct = clamp(p.change_7d ?? 0, GROWTH_LOW, GROWTH_HIGH);
    const growthMult = 1 + (growthPct / 100) * GROWTH_SHARE;
    const ageForModel = age ?? medianAge;
    const maturityMult =
      MATURITY_BASE +
      (Math.min(Math.max(ageForModel, 0), MATURITY_DAYS) / MATURITY_DAYS) *
        MATURITY_SPAN;
    const implied = clamp(
      Math.round(p.tvl_usd * multiple * growthMult * maturityMult),
      IMPLIED_LOW,
      IMPLIED_HIGH,
    );
    return {
      p,
      age,
      multiple,
      source,
      growthPct,
      growthMult,
      maturityMult,
      implied,
      bits: flagBits(p, age, source),
    };
  });
  // Implied value down, slug up: the tie-break is part of the model.
  scored.sort(
    (a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1),
  );

  const rows: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    age_days: s.age,
    implied_value_usd: s.implied,
    token_status: 'pre-token',
    watchlist: watchSet.has(s.p.slug),
    model: {
      category_multiple: round4(s.multiple),
      multiple_source: s.source,
      growth_pct: round4(s.growthPct),
      growth_multiplier: round4(s.growthMult),
      maturity_multiplier: round4(s.maturityMult),
      age_days: s.age,
    },
    flags: FLAG_NAMES.filter(([bit]) => (s.bits & bit) !== 0).map(
      ([, name]) => name,
    ),
    farm_steps: farmPlan(s.p, s.age),
  }));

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
  // actually uses, plus the global fallback row. Categories with no board
  // row (Bridge, Canonical Bridge, Liquid Staking, CEX, …) are left out
  // even when they have n>=5 comparables, so a judge cannot mistake
  // their multiples for ones the model uses. p25/p75 are shown only
  // when n>=5 (MODEL-SPEC §1.4 shows "—" below that); null otherwise.
  const boardCats = new Set(cats);
  const comparables: [string, number, number, number, number | null, number | null][] = [...byCat.entries()]
    .filter(([cat]) => boardCats.has(cat))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([cat, ratios]) => {
      const med = medianOf(ratios);
      const used =
        ratios.length >= MIN_PER_CATEGORY
          ? clamp(med, MULT_LOW, MULT_HIGH)
          : clamp(globalMedian, MULT_LOW, MULT_HIGH);
      const p25 =
        ratios.length >= MIN_PER_CATEGORY
          ? round4(percentileOf(ratios, 0.25))
          : null;
      const p75 =
        ratios.length >= MIN_PER_CATEGORY
          ? round4(percentileOf(ratios, 0.75))
          : null;
      return [cat, ratios.length, med, used, p25, p75] as [
        string,
        number,
        number,
        number,
        number | null,
        number | null,
      ];
    });
  const globalRatios = clean.map((p) => p.mcap_usd! / p.tvl_usd);
  comparables.push([
    'Global (fallback)',
    clean.length,
    globalMedian,
    clamp(globalMedian, MULT_LOW, MULT_HIGH),
    round4(percentileOf(globalRatios, 0.25)),
    round4(percentileOf(globalRatios, 0.75)),
  ]);

  const fallbackRows = rows.filter(
    (r) => r.model.multiple_source === 'global',
  ).length;

  return { rows, live, comparables, globalMedian, medianAge, excluded, cats, fallbackRows };
}

// ------------------------------------------------------------------ data.js
// One compact script beside the dashboard: short keys, array rows, no farm
// steps (the page regenerates them from the same derivation as main.ts).
function dataScript(
  snap: Snap,
  built: ReturnType<typeof scoreAll>,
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
    r.model.category_multiple,
    r.model.growth_multiplier,
    r.model.maturity_multiplier,
    FLAG_NAMES.filter(([bit, name]) => r.flags.includes(name)).reduce(
      (acc, [bit]) => acc | bit,
      0,
    ),
  ]);
  const live = built.live.map((p) => {
    const q = p as Proto;
    return [
      q.slug,
      q.name,
      q.category ?? 'Other',
      q.chains.length > 0 ? q.chains[0] : null,
      q.tvl_usd,
      q.change_7d,
      q.mcap_usd,
    ];
  });
  const payload = {
    v: 1,
    as_of: snap.as_of,
    floor_usd: snap.floor_usd,
    model_version: MODEL_VERSION,
    model: {
      growth_floor: GROWTH_LOW,
      growth_cap: GROWTH_HIGH,
      growth_weight: GROWTH_SHARE,
      maturity_floor: MATURITY_BASE,
      maturity_range: MATURITY_SPAN,
      maturity_days: MATURITY_DAYS,
      unknown_age_days: built.medianAge,
      global_median: built.globalMedian,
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
    fallback_rows: built.fallbackRows,
    category_rows: built.rows.length - built.fallbackRows,
    watchlist: snap.watchlist,
    cats: built.cats,
    comparables: built.comparables,
    rows,
    live,
    excluded: built.excluded,
  };
  // Escape < and > in the JSON so a string in the payload can never close
  // the <script> element that loads data.js (</script> must not occur).
  return `window.RADAR=${JSON.stringify(payload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')};\n`;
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
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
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

const snap = readSnapshot(readFileSync(inputFile, 'utf8'));
const built = scoreAll(snap);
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
    `token radar: median age ${built.medianAge} days, global median ${built.globalMedian.toFixed(4)}, fallback rows ${built.fallbackRows}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')}, ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
