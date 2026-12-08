# Token Radar — best-token-radar-20261204

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/KanekiCraynet/best-token-radar-20261204/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/KanekiCraynet/best-token-radar-20261204/reward.svg)](https://make.fun/bounty/token-radar-01)

Entry for the make.fun bounty **[Build the best token launch radar](https://make.fun/competitions/token-radar-01)** (`token-radar-01`).

A ranked board of **197 pre-token protocols** (40 watchlist + 157 early launch
candidates) from the frozen DefiLlama snapshot of 2026-11-14 — no live data,
no network at runtime, no hardcoded protocol names. Every row is scored by
one function of the snapshot's own figures, and the dashboard shows the
working: the category comparables, the multipliers, and the farm plan.

## The model ("radar-4")

```
log(mcap_usd) = 6.9646 + 0.5223 * log(tvl_usd)
implied       = fitted value × edge adjustment × token odds
```

- **Fitted size curve**: ordinary least squares of `log(mcap)` on
  `log(TVL)` over the 128 token-bearing comparables (`mcap > 0`, `tvl > 0`).
  A recorded mcap of 0 is missing data, not a zero value.
- **Edge adjustments**: stablecoin-adjacent, parent-token-trades,
  no-token-by-design and restaking-question factors, each stated with its
  reason in the dashboard. Flags are labels, not discounts.
- **Token odds**: the share of dated peers that record a token, by age
  bucket, shrunk toward the base rate; Brier-scored.
- **Term selection is held-out, twice**: every candidate term (log age, log
  chains, 7-day change, per-category effect) is kept only when it beats the
  base curve on BOTH leave-one-out and walk-forward miss (train on the
  oldest tokens, test on the newest). The category effect wins
  leave-one-out (×4.86 vs ×4.93) but loses walk-forward (×5.78 vs ×5.67),
  so v4 drops it — the fitted curve is one size curve for every row. The
  walk-forward in v3 was inverted (it trained on the newest tokens); v4
  fixes the direction and reports the honest numbers.
- **AUC evidence**: in-sample level 0.77 / ratio 0.68; held-out on the
  newest 25% level 0.55 / ratio 0.63 (n=24, 90% CI 0.48–0.92); random
  75/25 split level 0.80 / ratio 0.71 (n=32). The size signal is real
  in-sample and weak on new launches — the dashboard says so, with the
  numbers, instead of hiding it.
- **Rank stability**: 200 bootstrap refits of the fitted curve; rank 1
  never moves, rank 10 spans 10–11.
- **Excluded, not hidden**: 92 pre-token protocols are wrapped, staked or
  bridged products of tokens that already trade (e.g. WBTC, Coinbase Bridge).
  They are not launch candidates and are listed with their reason in the
  dashboard's "Not ranked" panel — a 240-row board would have put 8 of them
  in the top 10. All 758 protocols sit in exactly one ledger group: 197
  ranked + 128 priced + 288 recorded-no-cap + 145 out-by-rule.
- **Integrity strip**: snapshot sha256, the 758 ledger, the term-test table,
  odds Brier (5-fold CV 0.220 vs base 0.250; walk-forward 0.278 vs base
  0.280, n=162) and range honesty (P25–P75 50.0%, P10–P90 70.8% on the
  newest-quartile hold-out) are all on the page, checkable against the
  snapshot and `board.json`.

Top of the board: Sentora Curator $35,605,165 · Steakhouse Financial
$35,580,854 · Gauntlet $26,598,622 · Veda $26,472,702 · Polymarket
International $22,271,101.

## The dashboard ("Radar Senja")

Static, no network, no CDN, no webfont. Dark slate-navy + amber. Sortable and
filterable board (search, category, flag, watchlist-only), a separate Live
token tab (24 protocols by market cap — a fact, not a model), a per-protocol
detail drawer that recomputes the row in the page and checks it against
`board.json`, a model panel with the full comparables table, and a 10-step farm
plan per protocol (cost + time in every step, 14 category families).

## Run it

```bash
node main.ts --input <snapshot.json>   # writes /output by default
MAKEFUN_OUTPUT_DIR=out node main.ts --input path/to/snapshot.json
```

Node 22 standard library only. Two runs on the same snapshot are
byte-identical. `main.ts` reads `/input/snapshot.json` in the grader sandbox.

## Layout

```
main.ts                  the whole program: model, farm plans, data.js, dossier
vendor/makefun-board.ts  make.fun dossier library, copied from the kit, unchanged
dashboard/               index.html + app.css + app.js (static, no network)
board.json               the 197-row ranked board
data.js                  the dashboard's compact dataset (same board)
screenshots/              1-board.jpg · 2-detail.jpg · 3-filtered.jpg (1440×900)
dossier.json             built by buildDossier from the output above
```

Implied value is this entry's own claim, not a prediction of whether or when
a token is issued, and not financial advice.

---

<sub>Entered on [make.fun](https://make.fun/?ref=gabt7mpf&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
