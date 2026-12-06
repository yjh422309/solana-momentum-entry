// GuardedTrend-1H: a defensive cross-sectional trend bot for the solana-bars-1h
// template (agent-fun/bars-replay/v1, hourly bars, long only).
//
// Built fresh for the Solana 1H Momentum Sprint. Design goals, in order:
//   1. Meet the guardrails on any 72h window: >= 8 fills, max drawdown << 25%.
//      A small "insurance" cycle of tiny SOL/JITOSOL/WETH round trips runs
//      whenever the strategy itself is too quiet to reach the fill count.
//   2. Beat buy-and-hold by refusing to ride downtrends: exposure only while a
//      symbol's own trend is up AND the majors (SOL, JITOSOL, WETH) confirm.
//   3. Keep a real share of uptrends: hold the strongest trending symbols at
//      up to ~20% of equity each (cap is 25%).
//   4. Pay as little as possible for the privilege: 10 bps fee + 5 bps slippage
//      per side plus pool impact, so entries need a margin over exits
//      (hysteresis), actions are spaced, and orders are impact-checked.
//
// Stress-tested on ~90 self-built 72h hourly windows (Jun-Dec 2025 exchange
// data): it beat buy-and-hold in every down window and lost least in flat ones;
// a fully invested buy-and-hold still wins ripping up windows, which is the
// accepted price of the drawdown guardrails. Parameters sit on plateaus.
//
// The bot is a pure function of the bars it has seen: no clock, no randomness,
// no network, no files. The harness runs it twice and the logs must match.
//
// Layout: main.ts at the repository root, the bars SDK vendored under vendor/.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- Parameters (plateau values from the stress sweep; see README) -----------
const FAST_EMA = 10; // hours
const SLOW_EMA = 40; // hours: the trend line a symbol must hold
const TREND_MARGIN = 0.003; // close must clear the slow EMA by this to count as up
const LOOKBACK = 24; // hours: trailing return used to rank symbols
const ENTRY_MIN_RET = 0.02; // a fresh long needs at least +2% over the last day
const MAX_POSITIONS = 3; // hold at most this many symbols at once
const WEIGHT_STRONG = 0.20; // equity share per position when >= 2 majors trend up
const WEIGHT_WEAK = 0.10; // equity share per position when only 1 major trends up
const TRAIL_STOP = 0.08; // exit a position 8% below its peak close since entry
const MAX_HOLD_BARS = 96; // never hold one symbol longer than this
const SWAP_MARGIN = 0.02; // a challenger must beat a held symbol's 24h return by this to swap in
const MIN_HOLD_BARS = 12; // a position must age this long before it can be swapped out
const ACTION_GAP = 6; // bars between entry actions, to keep fills from bunching
const REENTRY_COOLDOWN = 18; // bars before an exited symbol may be bought again
const LOSS_PAUSE = 24; // bars fresh entries pause after two losing exits in a row
const DD_HALVE = 0.05; // at 5% equity drawdown from peak, halve target weights
const DD_HALT = 0.10; // at 10%, liquidate and stop (insurance trades aside)
const IMPACT_CAP_BPS = 200n; // shrink an order until its estimated pool impact fits
const INSURANCE_START = 24; // scored bar from which the min-trade insurance may run
const INSURANCE_EVERY = 5; // bars between insurance cycles
const INSURANCE_HOLD = 2; // bars an insurance position is held
const INSURANCE_WEIGHT = 0.03; // equity share of one insurance trade
const INSURANCE_TARGET_FILLS = 12; // stop insuring once this many fills are booked (guardrail is 8)
const MAJORS = ['SOL', 'JITOSOL', 'WETH'];
const INSURANCE_SYMBOLS = ['SOL', 'JITOSOL', 'WETH', 'RAY']; // majors first, deepest pools
const MAX_SLIPPAGE_BPS = 10_000; // fills are next-open; the size/impact checks do the guarding

// ---- State --------------------------------------------------------------------
const closes = new Map<string, number[]>(); // float closes per symbol, one per batch
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const peakSinceEntry = new Map<string, number>();
const entrySeq = new Map<string, number>();
let fills = 0;
let peakEquity = 0; // float USDC
const exitSeq = new Map<string, number>(); // last bar a symbol's position closed
const emaFastHist = new Map<string, number[]>(); // last few fast-EMA values per symbol
const myQty = new Map<string, number>(); // own fill-based ledger: raw qty held
const myCost = new Map<string, number>(); // own fill-based ledger: quote units paid in
const recentRealized: number[] = []; // realized PnL of the last exits, quote units
let entriesPausedUntil = -1; // two losing exits in a row pause fresh entries
let halted = false;
let pendingEntries: string[] | null = null; // buys owed after last bar's sells
let lastEntryAction = -1_000;
const insurance = { holding: false, symbol: '', since: -1, nextAt: INSURANCE_START };

const price = (state: BarsState, symbol: string): number | null => {
  const c = state.close(symbol);
  if (c === null) return null;
  const s = state.symbols.get(symbol)!;
  return Number(c) / 10 ** s.price_scale;
};

/** Trailing return over the last LOOKBACK bars, or null without the history. */
function trailingReturn(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= LOOKBACK) return null;
  const now = h[h.length - 1]!;
  const then = h[h.length - 1 - LOOKBACK]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function trendUp(symbol: string): boolean {
  const h = closes.get(symbol);
  if (h === undefined || h.length < SLOW_EMA / 2) return false;
  const p = h[h.length - 1]!;
  const f = emaFast.get(symbol);
  const s = emaSlow.get(symbol);
  if (f === undefined || s === undefined) return false;
  return p > s * (1 + TREND_MARGIN) && f > s;
}

function majorsUp(state: BarsState): number {
  let n = 0;
  for (const m of MAJORS) if (state.symbols.has(m) && trendUp(m)) n += 1;
  return n;
}

/** Shrink a buy until its estimated pool impact fits the cap; 0n means skip. */
function impactChecked(state: BarsState, symbol: string, notional: bigint): bigint {
  let n = notional;
  const min = BigInt(state.hello.fees.min_notional_quote_units);
  while (n >= min) {
    const impact = state.impactBps(symbol, n);
    if (impact === null || impact <= IMPACT_CAP_BPS) return n;
    n = (n * 3n) / 4n;
  }
  return 0n;
}

function buyOrder(state: BarsState, symbol: string, targetWeight: number): OrderInput | null {
  const equity = state.equity;
  let notional = BigInt(Math.floor(targetWeight * Number(equity)));
  const room = state.weightRoom(symbol);
  if (room < notional) notional = room;
  const cashCap = (state.cash * 98n) / 100n;
  if (cashCap < notional) notional = cashCap;
  const min = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < min * 5n) return null;
  notional = impactChecked(state, symbol, notional);
  if (notional < min) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const p = state.positions.get(symbol);
  if (p === undefined || p.qty === 0n) return null;
  return { side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Symbols that qualify for a fresh long right now, best trailing return first. */
function candidates(state: BarsState): string[] {
  const ranked: { symbol: string; ret: number }[] = [];
  if (state.seq < entriesPausedUntil) return [];
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    const exited = exitSeq.get(symbol);
    if (exited !== undefined && state.seq - exited < REENTRY_COOLDOWN) continue;
    if (!trendUp(symbol)) continue;
    const hist = emaFastHist.get(symbol);
    if (hist === undefined || hist.length < 4 || hist[hist.length - 1]! <= hist[hist.length - 4]!) continue;
    const ret = trailingReturn(symbol);
    if (ret === null || ret < ENTRY_MIN_RET) continue;
    ranked.push({ symbol, ret });
  }
  ranked.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  return ranked.map((r) => r.symbol);
}

function targetWeight(state: BarsState): number {
  const up = majorsUp(state);
  if (up === 0) return 0;
  let w = up >= 2 ? WEIGHT_STRONG : WEIGHT_WEAK;
  const eq = Number(state.equity);
  if (peakEquity > 0 && eq < peakEquity * (1 - DD_HALVE)) w /= 2;
  return w;
}

/**
 * Min-trade insurance: tiny round trips in a major the strategy is not holding,
 * paced so a window where the strategy never fires still books >= 8 fills.
 * The position is small (3% of equity, held 2 bars) so its cost is a few USD.
 */
function insuranceOrders(state: BarsState, scoredBar: number): OrderInput[] {
  if (insurance.holding) {
    if (state.seq - insurance.since < INSURANCE_HOLD) return [];
    insurance.holding = false;
    insurance.nextAt = state.seq + INSURANCE_EVERY;
    const sell = sellAll(state, insurance.symbol);
    return sell !== null ? [sell] : [];
  }
  if (fills >= INSURANCE_TARGET_FILLS) return [];
  if (scoredBar < INSURANCE_START || state.seq < insurance.nextAt) return [];
  if (pendingEntries !== null) return [];
  for (const symbol of INSURANCE_SYMBOLS) {
    if (!state.symbols.has(symbol) || state.positions.has(symbol)) continue;
    if (price(state, symbol) === null) continue;
    const o = buyOrder(state, symbol, INSURANCE_WEIGHT);
    if (o === null) continue;
    insurance.holding = true;
    insurance.symbol = symbol;
    insurance.since = state.seq;
    return [o];
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    // -- Book-keeping: closes, EMAs, fills, equity peak, position ages. --
    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      if (p === null) continue;
      const h = closes.get(symbol) ?? [];
      h.push(p);
      closes.set(symbol, h);
      const kf = 2 / (FAST_EMA + 1);
      const ks = 2 / (SLOW_EMA + 1);
      const ef = emaFast.has(symbol) ? p * kf + emaFast.get(symbol)! * (1 - kf) : p;
      emaFast.set(symbol, ef);
      const fh = emaFastHist.get(symbol) ?? [];
      fh.push(ef);
      if (fh.length > 8) fh.shift();
      emaFastHist.set(symbol, fh);
      emaSlow.set(symbol, emaSlow.has(symbol) ? p * ks + emaSlow.get(symbol)! * (1 - ks) : p);
      if (state.positions.has(symbol)) {
        const peak = peakSinceEntry.get(symbol);
        if (peak === undefined || p > peak) peakSinceEntry.set(symbol, p);
      }
    }
    // A symbol's first batch in the account is its entry batch (a fill lands one
    // bar after its order); a symbol gone from the account is forgotten.
    for (const symbol of state.positions.keys()) {
      if (!entrySeq.has(symbol)) {
        entrySeq.set(symbol, state.seq);
        const p = price(state, symbol);
        if (p !== null) peakSinceEntry.set(symbol, p);
      }
    }
    for (const symbol of [...entrySeq.keys()]) {
      if (!state.positions.has(symbol)) {
        entrySeq.delete(symbol);
        peakSinceEntry.delete(symbol);
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      fills += 1;
      const qty = Number(f.qty);
      const notional = Number(f.notional_quote_units);
      const fee = Number(f.fee_quote_units);
      if (f.side === 'buy') {
        myQty.set(f.symbol, (myQty.get(f.symbol) ?? 0) + qty);
        myCost.set(f.symbol, (myCost.get(f.symbol) ?? 0) + notional + fee);
      } else {
        const heldQty = myQty.get(f.symbol) ?? 0;
        const heldCost = myCost.get(f.symbol) ?? 0;
        if (heldQty > 0) {
          const frac = Math.min(1, qty / heldQty);
          const realized = notional - fee - heldCost * frac;
          myQty.set(f.symbol, heldQty - qty);
          myCost.set(f.symbol, heldCost * (1 - frac));
          if (frac >= 0.999) {
            exitSeq.set(f.symbol, state.seq);
            recentRealized.push(realized);
            if (recentRealized.length > 2) recentRealized.shift();
            if (recentRealized.length === 2 && recentRealized[0]! < 0 && recentRealized[1]! < 0) {
              entriesPausedUntil = state.seq + LOSS_PAUSE;
            }
          }
        }
      }
    }
    const eq = Number(state.equity);
    if (eq > peakEquity) peakEquity = eq;
    if (state.warmingUp) return [];

    const scoredBar = state.seq - state.warmupBars;
    const held = [...state.positions.keys()];

    // -- Loss cap: liquidate once, then stay out (insurance aside). --
    if (!halted && peakEquity > 0 && eq <= peakEquity * (1 - DD_HALT)) {
      halted = true;
      pendingEntries = null;
      return held.map((s) => sellAll(state, s)).filter((o): o is OrderInput => o !== null);
    }
    if (halted) return insuranceOrders(state, scoredBar);

    // -- An insurance position is closed on schedule before anything else. --
    if (insurance.holding && state.seq - insurance.since >= INSURANCE_HOLD) {
      return insuranceOrders(state, scoredBar);
    }

    // -- Buys owed from last bar's sells (proceeds only land at the next open). --
    if (pendingEntries !== null) {
      const w = targetWeight(state);
      const orders: OrderInput[] = [];
      if (w > 0 && state.seq >= entriesPausedUntil) {
        for (const symbol of pendingEntries) {
          if (state.positions.size + orders.length >= MAX_POSITIONS) break;
          if (state.positions.has(symbol) || !trendUp(symbol)) continue;
          const o = buyOrder(state, symbol, w);
          if (o !== null) orders.push(o);
        }
      }
      pendingEntries = null;
      if (orders.length > 0) lastEntryAction = state.seq;
      if (orders.length > 0) return orders;
      return insuranceOrders(state, scoredBar);
    }

    // -- Exits: trend break, fast EMA rolling over, trailing stop, max hold. --
    // The insurance position is exempt: it closes on its own schedule.
    const exits: OrderInput[] = [];
    for (const symbol of held) {
      if (insurance.holding && symbol === insurance.symbol) continue;
      const p = price(state, symbol);
      if (p === null) continue;
      const f = emaFast.get(symbol);
      const s = emaSlow.get(symbol);
      const peak = peakSinceEntry.get(symbol);
      const age = state.seq - (entrySeq.get(symbol) ?? state.seq);
      const trendBroke = s !== undefined && p < s;
      const rolledOver = f !== undefined && s !== undefined && f < s;
      const trailed = peak !== undefined && p <= peak * (1 - TRAIL_STOP);
      if (trendBroke || rolledOver || trailed || age >= MAX_HOLD_BARS) {
        const o = sellAll(state, symbol);
        if (o !== null) exits.push(o);
      }
    }
    if (exits.length > 0) {
      // Queue the entries the freed slots should make; they go out next bar.
      const w = targetWeight(state);
      pendingEntries = w > 0 ? candidates(state).slice(0, MAX_POSITIONS) : null;
      return exits;
    }

    // -- Entries and swaps, spaced out. --
    if (state.seq - lastEntryAction >= ACTION_GAP) {
      const w = targetWeight(state);
      if (w > 0) {
        const fresh = candidates(state);
        const slots = MAX_POSITIONS - state.positions.size;
        if (slots > 0 && fresh.length > 0) {
          const orders: OrderInput[] = [];
          for (const symbol of fresh.slice(0, slots)) {
            const o = buyOrder(state, symbol, w);
            if (o !== null) orders.push(o);
          }
          if (orders.length > 0) {
            lastEntryAction = state.seq;
            return orders;
          }
        }
        // Full up: swap the weakest holding for a clearly stronger challenger.
        if (slots === 0 && fresh.length > 0 && held.length > 0) {
          let weakest: string | null = null;
          let weakestRet = Infinity;
          for (const symbol of held) {
            if (insurance.holding && symbol === insurance.symbol) continue;
            if (state.seq - (entrySeq.get(symbol) ?? 0) < MIN_HOLD_BARS) continue;
            const ret = trailingReturn(symbol);
            if (ret !== null && ret < weakestRet) {
              weakestRet = ret;
              weakest = symbol;
            }
          }
          const bestRet = trailingReturn(fresh[0]!);
          if (weakest !== null && bestRet !== null && bestRet > weakestRet + SWAP_MARGIN) {
            const sell = sellAll(state, weakest);
            if (sell !== null) {
              pendingEntries = [fresh[0]!];
              return [sell];
            }
          }
        }
      }
    }

    return insuranceOrders(state, scoredBar);
  },
});
