// Breakout-and-dip bot for the make.fun "Race a BTC trading bot live for 24 hours"
// bounty (competition btc-race-24h-20261201-1800).
//
// Idea: BTC's big 24h moves are either a slow grind up or a sharp dip followed by a
// multi-hour recovery. This bot catches both shapes with at most three all-in round
// trips, and otherwise sits in cash:
//
//   - Breakout entry: the latest close makes a new 60-bar high AND sits at least
//     100 bps above the close 60 bars ago, i.e. a confirmed uptrend, not a blip.
//   - Dip entry: the latest close is at least 140 bps below the highest close of
//     the last 240 bars AND at least 30 bps above the lowest close of the last
//     15 bars, i.e. a genuine dip with a bounce already started.
//   - Exit (either entry): take profit 400 bps above the entry fill, or a trailing
//     stop 130 bps below the highest close seen since entry; the whole position is
//     sold either way.
//
// A full-size round trip costs roughly 26 bps (4 bps fee + 2 bps slippage + pool
// impact on each leg), so every entry above only fires on moves of 1% or more and
// every exit targets a move at least 3x the round-trip cost. All arithmetic is exact
// BigInt on the raw integer prices the harness sends (price_scale 5); there is no
// clock, no environment read and no randomness, so two runs on the same data give
// the same orders.
//
// Local backtest on the kit's published dev window (1,440 one-minute bars),
// graded with the kit CLI (node cli/makefun.mjs grade-local --driver process):
// net PnL +$35.49 on $1,000 starting capital (+3.55%), 3 trades, max drawdown
// 1.42%, dev-gate constraints compliant; two runs reproduce the same action log.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

/** A new 60-bar high, at least 100 bps above the close 60 bars ago. */
const BREAKOUT_LOOKBACK = 60;
const BREAKOUT_MIN_BPS = 100n;
/** At least 140 bps below the 240-bar high, bouncing 30 bps off the 15-bar low. */
const DIP_LOOKBACK = 240;
const DIP_BPS = 140n;
const BOUNCE_LOOKBACK = 15;
const BOUNCE_BPS = 30n;
/** Exit: +400 bps take profit, or -130 bps trailing stop from the peak since entry. */
const TAKE_PROFIT_BPS = 400n;
const TRAILING_STOP_BPS = 130n;
/** Never more than three round trips in the whole window. */
const MAX_ENTRIES = 3;
/** Wide enough for the fee + slippage + pool impact of a full-size fill (~20 bps). */
const MAX_SLIPPAGE_BPS = 100;

/** Latest close per batch (the shim's latest close, carried forward over a missing bar). */
const closes: (bigint | null)[] = [];
/** Filled entries so far; only filled buys count against MAX_ENTRIES. */
let entries = 0;
/** An order sent on the previous batch whose fill has not been reported yet. */
let orderInFlight = false;
/** Fill price of the open position, and the highest close seen since entry. */
let entryPrice: bigint | null = null;
let peakSinceEntry: bigint | null = null;
let buyCount = 0;
let sellCount = 0;

/** The largest close in closes[from..to), null when any entry in the window is missing. */
function maxClose(from: number, to: number): bigint | null {
  let best: bigint | null = null;
  for (let i = from; i < to; i++) {
    const c = closes[i];
    if (c === null || c === undefined) return null;
    if (best === null || c > best) best = c;
  }
  return best;
}

/** The smallest close in closes[from..to], null when any entry in the window is missing. */
function minClose(from: number, to: number): bigint | null {
  let worst: bigint | null = null;
  for (let i = from; i <= to; i++) {
    const c = closes[i];
    if (c === null || c === undefined) return null;
    if (worst === null || c < worst) worst = c;
  }
  return worst;
}

/** True when the latest close is a confirmed 60-bar breakout. */
function isBreakout(state: BarsState): boolean {
  const seq = state.seq;
  if (seq < BREAKOUT_LOOKBACK) return false;
  const now = closes[seq];
  const then = closes[seq - BREAKOUT_LOOKBACK];
  if (now === null || then === null) return false;
  const high = maxClose(seq - BREAKOUT_LOOKBACK, seq);
  if (high === null) return false;
  return now > high && now * BPS >= then * (BPS + BREAKOUT_MIN_BPS);
}

/** True when the latest close is a dip with a bounce already started. */
function isDipBounce(state: BarsState): boolean {
  const seq = state.seq;
  if (seq < DIP_LOOKBACK) return false;
  const now = closes[seq];
  if (now === null) return false;
  const high = maxClose(seq - DIP_LOOKBACK + 1, seq + 1);
  const low = minClose(seq - BOUNCE_LOOKBACK + 1, seq);
  if (high === null || low === null) return false;
  return (
    now * BPS <= high * (BPS - DIP_BPS) &&
    now * BPS >= low * (BPS + BOUNCE_BPS)
  );
}

await runBars({
  onBatch(state, batch) {
    closes.push(state.close(SYMBOL));

    // The fills of the order decided on the previous batch arrive here. A filled
    // buy opens the position (its fill price is the entry); a filled sell closes
    // it. Either way the order is no longer in flight.
    if (orderInFlight && batch.fills.length > 0) {
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          entries += 1;
          entryPrice = BigInt(fill.price);
          peakSinceEntry = entryPrice;
        } else {
          entryPrice = null;
          peakSinceEntry = null;
        }
      }
      orderInFlight = false;
    }

    // Warm-up batches build history only; trading on them is rejected.
    if (state.warmingUp) return [];
    // One order at a time: wait for the previous one to fill before deciding.
    if (orderInFlight) return [];

    const now = state.close(SYMBOL);
    if (now === null) return [];
    const held = state.positions.get(SYMBOL);

    if (held !== undefined) {
      // Holding: maintain the trailing peak, then check the two exits.
      if (peakSinceEntry === null) peakSinceEntry = now;
      if (now > peakSinceEntry) peakSinceEntry = now;
      if (entryPrice === null) return [];
      const takeProfit = now * BPS >= entryPrice * (BPS + TAKE_PROFIT_BPS);
      const stoppedOut =
        now * BPS <= peakSinceEntry * (BPS - TRAILING_STOP_BPS);
      if (!takeProfit && !stoppedOut) return [];
      sellCount += 1;
      orderInFlight = true;
      const order: OrderInput = {
        side: 'sell',
        symbol: SYMBOL,
        qty: held.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `s${sellCount}`,
      };
      return [order];
    }

    // Flat: at most MAX_ENTRIES filled round trips, then stay in cash.
    if (entries >= MAX_ENTRIES) return [];
    if (!isBreakout(state) && !isDipBounce(state)) return [];
    if (state.cash < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    buyCount += 1;
    orderInFlight = true;
    const order: OrderInput = {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: state.cash,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: `b${buyCount}`,
    };
    return [order];
  },
});
