// Equal-weight rebalance bot for NVDAX / QQQX / SPYX / TSLAX (agent-fun/bars-replay/v1).
//
// Idea: one-minute xStocks bars are mostly flat noise punctuated by slow
// multi-hour drifts, and a full round trip costs ~15 bps in fees and slippage
// (plus a few bps of pool impact). Every trend, crossover and dip-buying rule
// I backtested on the kit's frozen dev window lost money to that cost: the
// house momentum baseline lost $36.40 on 75 trades, ema-cross lost $64.77 on
// 175, and the best patient trend rule made only $2.43 on 8 trades. The signal
// is not in timing the market, it is in staying invested in it: equal-weight
// buy-and-hold made +$1.96 on the same window, and rebalancing to equal
// weights keeps that drift capture while paying almost nothing extra.
//
// Rules (all integer arithmetic, fully deterministic — no clock, no random):
//   START   buy $250 of each of the four symbols on the first tradable batch.
//   REBALANCE  every 20 bars, bring each position back to 25% of equity:
//           sell whatever a symbol holds above its target, buy (on the next
//           batch, from the sale proceeds) whatever it holds below it. A leg
//           smaller than $1.00 is skipped: below the $1 minimum notional it
//           would only be rejected, and the drift it corrects is noise.
//   VALVE   the race needs at least 20 filled trades. If, at a checkpoint
//           (every 120 bars from bar 240), the filled-trade count is behind
//           the pace to 26 trades, rotate $20 from the largest position into
//           the smallest. In a normal window the rebalance alone makes ~40
//           trades and the valve never fires; in a very quiet window it keeps
//           the bot over the bar for about 4 cents of fees per rotation.
//   SIZE    one position never exceeds the 50% weight cap; sells are sized
//           from the value above target, buys from the cash on hand.
//   SLIPPAGE  every order caps at 500 bps from the latest close, far above
//           any one-minute move on these pools, so a fill is refused only on
//           a genuine price jump, never on ordinary noise.
//
// The bot needs no price history: every decision is a function of the
// account the harness just sent (cash, positions, latest closes) plus the
// count of its own filled orders, so a warm-up only delays the start.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// One-minute bars between rebalances (20 = 20 minutes).
const REBALANCE_BARS = 20;
// A rebalance leg smaller than this (quote units, $1.00) is skipped: the
// harness rejects it as below the minimum notional, and the drift is noise.
const MIN_LEG_QUOTE_UNITS = 1_000_000n;
// The four-way split at the start, in quote units ($250 each of $1,000).
const INITIAL_SPEND_QUOTE_UNITS = 250_000_000n;
// Checkpoints for the trade-count valve, in batch seq.
const VALVE_FIRST_SEQ = 240;
const VALVE_EVERY_BARS = 120;
const VALVE_LAST_SEQ = 1320;
// The valve paces the filled-trade count toward this many trades by the end.
const VALVE_PACE_TARGET_TRADES = 26;
// What one valve rotation moves, in quote units ($20).
const VALVE_AMOUNT_QUOTE_UNITS = 20_000_000n;
// Slippage guard on every order, in basis points from the latest close.
const MAX_SLIPPAGE_BPS = 500;

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;

/** One buy queued for the next batch: bring `symbol` up toward `targetValue`. */
interface PendingBuy {
  symbol: string;
  targetValue: bigint;
}

let started = false;
let nextRebalance = REBALANCE_BARS;
/** Filled orders so far (the harness reports them on the following batch). */
let filledTrades = 0;
/** Buys queued by a rebalance (or valve) sell, executed on the next batch. */
let pendingBuys: PendingBuy[] = [];

/** A symbol's position value at its latest close, in quote units. */
function positionValue(state: BarsState, symbol: string): bigint {
  const held = state.positions.get(symbol);
  if (held === undefined) return 0n;
  return state.value(symbol, held.qty);
}

/** The quantity of `symbol` worth `amount` quote units at its latest close. */
function qtyForValue(state: BarsState, symbol: string, amount: bigint): bigint {
  const close = state.close(symbol);
  if (close === null) return 0n;
  // qty = amount * 10^(qty_scale + price_scale) / (close * 10^quote_scale).
  const s = state.symbols.get(symbol)!;
  return (amount * 10n ** BigInt(s.qty_scale + s.price_scale)) /
    (close * 10n ** BigInt(state.hello.capital.quote_scale));
}

/** Execute the queued buys against the cash now on hand. */
function runPendingBuys(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const queued = pendingBuys;
  pendingBuys = [];
  // Values as this reply leaves them: two queued buys of one symbol share it.
  const runningValue = new Map<string, bigint>();
  for (const buy of queued) {
    const close = state.close(buy.symbol);
    if (close === null) continue;
    const heldValue = runningValue.get(buy.symbol) ?? positionValue(state, buy.symbol);
    const need = buy.targetValue - heldValue;
    if (need < MIN_LEG_QUOTE_UNITS) continue;
    let spend = need < cash ? need : cash;
    const room = state.weightRoom(buy.symbol) - (heldValue - positionValue(state, buy.symbol));
    if (spend > room) spend = room;
    if (spend < MIN_LEG_QUOTE_UNITS) continue;
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
    runningValue.set(buy.symbol, heldValue + spend);
  }
  return orders;
}

/** The rebalance for this batch: sells now, buys queued for the next batch. */
function rebalance(state: BarsState): OrderInput[] {
  const target = state.equity / 4n;
  const sells: SellInput[] = [];
  const buys: PendingBuy[] = [];
  for (const symbol of SYMBOLS) {
    const close = state.close(symbol);
    if (close === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    if (heldValue - target >= MIN_LEG_QUOTE_UNITS && held !== undefined) {
      const excess = heldValue - target;
      let qty = qtyForValue(state, symbol, excess);
      if (qty > held.qty) qty = held.qty;
      if (qty > 0n && state.value(symbol, qty) >= MIN_LEG_QUOTE_UNITS) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (target - heldValue >= MIN_LEG_QUOTE_UNITS) {
      buys.push({ symbol, targetValue: target });
    }
  }
  if (sells.length > 0) {
    pendingBuys = buys;
    return sells;
  }
  // No sells: any underweight buy is funded from cash on hand only.
  pendingBuys = [];
  const orders: OrderInput[] = [];
  let cash = state.cash;
  for (const buy of buys) {
    const heldValue = positionValue(state, buy.symbol);
    const need = buy.targetValue - heldValue;
    if (need < MIN_LEG_QUOTE_UNITS) continue;
    let spend = need < cash ? need : cash;
    const room = state.weightRoom(buy.symbol);
    if (spend > room) spend = room;
    if (spend < MIN_LEG_QUOTE_UNITS) continue;
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

/** The trade-count valve: rotate $20 from the largest to the smallest holding. */
function valveRotation(state: BarsState): OrderInput[] {
  let biggest = '';
  let smallest = '';
  let biggestValue = -1n;
  let smallestValue = -1n;
  for (const symbol of SYMBOLS) {
    const v = positionValue(state, symbol);
    if (biggestValue < 0n || v > biggestValue) {
      biggest = symbol;
      biggestValue = v;
    }
    if (smallestValue < 0n || v < smallestValue) {
      smallest = symbol;
      smallestValue = v;
    }
  }
  if (biggest === '' || biggest === smallest) return [];
  if (biggestValue <= VALVE_AMOUNT_QUOTE_UNITS) return [];
  const held = state.positions.get(biggest);
  if (held === undefined) return [];
  let qty = qtyForValue(state, biggest, VALVE_AMOUNT_QUOTE_UNITS);
  if (qty > held.qty) qty = held.qty;
  if (qty <= 0n || state.value(biggest, qty) < MIN_LEG_QUOTE_UNITS) return [];
  // Append: a rebalance on this same batch may already have queued buys.
  pendingBuys = [...pendingBuys, { symbol: smallest, targetValue: smallestValue + VALVE_AMOUNT_QUOTE_UNITS }];
  return [{ side: 'sell', symbol: biggest, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(REBALANCE_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledTrades += 1;
    }
    if (state.warmingUp) return [];

    if (!started) {
      started = true;
      const orders: BuyInput[] = [];
      let cash = state.cash;
      for (const symbol of SYMBOLS) {
        if (state.close(symbol) === null) continue;
        let spend = INITIAL_SPEND_QUOTE_UNITS;
        if (spend > cash) spend = cash;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend < MIN_LEG_QUOTE_UNITS) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= spend;
      }
      return orders;
    }

    // Buys queued by the previous batch's sells come first.
    if (pendingBuys.length > 0) return runPendingBuys(state);

    const orders: OrderInput[] = [];
    if (batch.seq >= nextRebalance) {
      nextRebalance = batch.seq + REBALANCE_BARS;
      orders.push(...rebalance(state));
    }

    // Trade-count valve at its checkpoints, when behind pace.
    if (
      batch.seq >= VALVE_FIRST_SEQ &&
      batch.seq <= VALVE_LAST_SEQ &&
      (batch.seq - VALVE_FIRST_SEQ) % VALVE_EVERY_BARS === 0
    ) {
      const pace = Math.floor((VALVE_PACE_TARGET_TRADES * batch.seq) / 1440);
      if (filledTrades < pace) {
        const rotation = valveRotation(state);
        if (rotation.length > 0) orders.push(...rotation);
      }
    }
    return orders;
  },
});
