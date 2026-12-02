// Duskline Stocks Hunter — stocks-race-24h-20261202-0400
//
// A bot that trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) on
// 1-minute bars, long only, $1,000 of paper money.
//
// Why this shape: on the published dev window the whole day is choppy and
// slightly up (NVDAX +0.15%, QQQX +0.51%, SPYX +0.22%, TSLAX +1.33%), and
// every frequent-trading baseline loses $30-65 there (momentum -$36.40 on
// 75 trades, ema-cross -$64.77 on 175, rsi-bollinger -$31.87, adx-momentum
// -$54.51), while buy-and-hold makes only +$1.96 on 4 trades. A round trip
// costs ~35-40 bps in fee, slippage and impact, so short-horizon signals
// cannot pay for themselves: the money is in the rare big moves. This bot
// therefore trades only two selective signals, and works each order in four
// slices over four bars (a TWAP-style execution: it averages the entry
// across the first minutes of the move and cuts the price impact of any
// single fill, which also keeps the bot trading through the day instead of
// firing once and sitting out).
//
// Signals (per symbol, on its own closes):
//   - REVERSAL: the 60-bar return is at most -80 bps and the 5-bar return
//     is at least +20 bps (a sharp V-shaped dip that has started to bounce).
//   - IGNITION: EMA(8) crosses above EMA(21) while the 30-bar return is at
//     least +30 bps (a momentum ignition with the trend behind it).
//   - DRIFT (QQQX/SPYX only, the quiet index trackers): the 120-bar return
//     is at most -25 bps while the 60-bar return is above -40 bps (a small
//     dip inside the slow upward drift), held long and patiently.
// Exits: take profit / hard stop / trailing stop once armed / max hold.
// A stop-loss exit starts a 30-bar cooldown for that symbol. A 10% equity
// drawdown from the peak halts new entries (the race bar is 25%).
// No new entries in the last 60 bars of the window.
//
// Deterministic: every decision comes from the bars and the account the
// harness sends. No clock, no randomness, no network, no files.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const FAST_SPAN = 8;
const SLOW_SPAN = 21;
const HISTORY_BARS = 120;
const SIZE_FRAC_BPS = 2500; // each position at most 25% of equity
const NSLICE = 4; // entry and exit are worked in this many slices
const MAX_SLIPPAGE_BPS = 200;
const COOLDOWN_BARS = 30;
const NO_ENTRY_AFTER_SEQ = 1380; // the window is 1,440 bars; keep the tail clean
const DD_HALT_BPS = 1000; // stop new entries past a 10% drawdown from peak equity

// Reversal: 60-bar dip, 5-bar bounce. Ignition: EMA cross + 30-bar rise.
const REV_R60_BPS = -80;
const REV_R5_BPS = 20;
const IGN_R30_BPS = 30;
// Drift (QQQX/SPYX): 120-bar dip inside the slow drift.
const DRIFT_R120_BPS = -25;
const DRIFT_R60_FLOOR_BPS = -40;

interface ExitSpec {
  tpBps: bigint;
  slBps: bigint;
  trailArmBps: bigint;
  trailBps: bigint;
  maxHold: number;
}
const CORE_EXIT: ExitSpec = { tpBps: 300n, slBps: 90n, trailArmBps: 130n, trailBps: 60n, maxHold: 480 };
const DRIFT_EXIT: ExitSpec = { tpBps: 80n, slBps: 50n, trailArmBps: 10000n, trailBps: 10000n, maxHold: 720 };

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  closes: number[];
  fast: Ema;
  slow: Ema;
  gap: number | null;
  now: number | null;
}

interface Plan {
  kind: 'core' | 'drift';
  exit: ExitSpec;
  inLeft: number;
  sliceUsdc: bigint;
  signalSeq: number;
  outLeft: number;
  peak: bigint;
  bars: number;
}

const series = new Map<string, Series>();
const plans = new Map<string, Plan>();
/** Stop-loss cooldowns, kept apart from plans: a plan is forgotten once its
 * position is gone, but the cooldown must outlive it. */
const coolUntil = new Map<string, number>();
let peakEquity = 0n;

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function pushBar(bar: Bar, priceScale: number): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      closes: [],
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      gap: null,
      now: null,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c) / 10 ** priceScale;
  s.closes.push(c);
  stepEma(s.fast, c);
  stepEma(s.slow, c);
  s.gap = s.now;
  s.now = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
  return s;
}

/** Return over the last k closes of a series, in basis points (null when too short). */
function retBps(s: Series, k: number): number | null {
  const n = s.closes.length;
  if (n <= k) return null;
  const now = s.closes[n - 1];
  const then = s.closes[n - 1 - k];
  if (then === 0) return null;
  return ((now / then) - 1) * 10000;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      pushBar(bar, sym !== undefined ? sym.price_scale : 7);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    if (state.equity > peakEquity) peakEquity = state.equity;
    const ddBps = peakEquity > 0n ? ((peakEquity - state.equity) * 10000n) / peakEquity : 0n;
    const halted = ddBps >= BigInt(DD_HALT_BPS);

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    // Cash the account holds now. Sells decided here land at the next open
    // and never fund a buy of this reply, so every buy pushed below spends
    // down this balance as it is decided; a slice that no longer fits is
    // skipped this bar and retried on the next, never sent to be refused.
    let cashLeft = state.cash;

    // Forget plans whose position is gone and nothing is pending.
    for (const [symbol, plan] of plans) {
      if (state.positions.get(symbol) === undefined && plan.inLeft === 0 && plan.outLeft === 0) {
        plans.delete(symbol);
      }
    }

    // 1. Continue staged exits, and trigger new ones.
    for (const symbol of SYMBOLS) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const plan = plans.get(symbol);
      if (plan === undefined) continue;
      const value = state.value(symbol, held.qty);
      if (value > plan.peak) plan.peak = value;
      plan.bars += 1;
      if (plan.outLeft > 0) {
        const last = plan.outLeft === 1;
        const qty = last ? held.qty : held.qty / BigInt(plan.outLeft);
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        plan.outLeft -= 1;
        continue;
      }
      if (plan.inLeft > 0) continue; // still scaling in; exits wait for the full position
      const ret = ((value - held.cost) * 10000n) / held.cost;
      const trail = plan.peak > 0n ? ((value - plan.peak) * 10000n) / plan.peak : 0n;
      let why: 'tp' | 'sl' | 'trail' | 'hold' | null = null;
      if (ret >= plan.exit.tpBps) why = 'tp';
      else if (ret <= -plan.exit.slBps) why = 'sl';
      else if (ret >= plan.exit.trailArmBps && trail <= -plan.exit.trailBps) why = 'trail';
      else if (plan.bars >= plan.exit.maxHold) why = 'hold';
      if (why !== null) {
        if (why === 'sl') coolUntil.set(symbol, state.seq + COOLDOWN_BARS);
        plan.outLeft = NSLICE;
        const qty = held.qty / BigInt(NSLICE);
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        plan.outLeft -= 1;
      }
    }

    // 2. Continue staged entries.
    for (const symbol of SYMBOLS) {
      const plan = plans.get(symbol);
      if (plan === undefined || plan.inLeft === 0) continue;
      if (plan.outLeft > 0) {
        plan.inLeft = 0; // an exit started mid-entry: stop scaling in
        continue;
      }
      if (state.seq - plan.signalSeq > 10) {
        plan.inLeft = 0; // stale: the move is gone, do not chase it
        continue;
      }
      if (plan.sliceUsdc > cashLeft) continue; // not enough cash this bar; retry next
      buys.push({ side: 'buy', symbol, notional_quote_units: plan.sliceUsdc, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= plan.sliceUsdc;
      plan.inLeft -= 1;
    }

    // 3. New entry signals.
    if (!halted && state.seq < NO_ENTRY_AFTER_SEQ) {
      for (const symbol of SYMBOLS) {
        if (!fresh.has(symbol)) continue;
        if (plans.has(symbol)) continue;
        const s = series.get(symbol);
        if (s === undefined || s.closes.length <= HISTORY_BARS) continue;
        const held = state.positions.get(symbol);
        if (held !== undefined) continue;
        const r60 = retBps(s, 60);
        const r30 = retBps(s, 30);
        const r5 = retBps(s, 5);
        const r120 = retBps(s, 120);
        if (r60 === null || r30 === null || r5 === null || r120 === null) continue;
        if ((coolUntil.get(symbol) ?? -1) > state.seq) continue;
        const crossUp = s.now !== null && s.gap !== null && s.now > 0 && s.gap <= 0;
        let kind: 'core' | 'drift' | null = null;
        let exit: ExitSpec | null = null;
        if (r60 <= REV_R60_BPS && r5 >= REV_R5_BPS) {
          kind = 'core';
          exit = CORE_EXIT;
        } else if (crossUp && r30 >= IGN_R30_BPS) {
          kind = 'core';
          exit = CORE_EXIT;
        } else if (
          (symbol === 'QQQX' || symbol === 'SPYX') &&
          r120 <= DRIFT_R120_BPS &&
          r60 > DRIFT_R60_FLOOR_BPS
        ) {
          kind = 'drift';
          exit = DRIFT_EXIT;
        }
        if (kind === null || exit === null) continue;
        const byWeight = (state.equity * BigInt(SIZE_FRAC_BPS)) / BPS;
        const target = byWeight < cashLeft ? byWeight : cashLeft;
        const slice = target / BigInt(NSLICE);
        if (slice < BigInt(fees.min_notional_quote_units)) continue;
        plans.set(symbol, {
          kind,
          exit,
          inLeft: NSLICE,
          sliceUsdc: slice,
          signalSeq: state.seq,
          outLeft: 0,
          peak: 0n,
          bars: 0,
        });
        buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= slice;
        plans.get(symbol)!.inLeft -= 1;
      }
    }

    // Sells first, then buys; never over the per-bar order cap.
    const orders: (SellInput | BuyInput)[] = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    return orders;
  },
});
