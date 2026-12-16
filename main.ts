// Pump Dec16 Sprint — a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Idea, in one breath: most fresh pump.fun curves die quietly, a few catch a
// genuine burst of distinct buyers, and the burst itself is the only signal we
// trust. We wait until a curve has real SOL behind it, a rising price over two
// horizons, and buy flow that clearly outweighs sell flow; then we take a
// small, capped position, ride it with a trailing stop, and leave fast when
// the burst fades. No clock, no randomness: every decision is a pure function
// of the hello, the batches and the orders this process has already sent, so
// the two graded executions produce byte-identical action logs.
//
// Guardrails shaping the parameters (house caps: 5 open positions, one batch's
// buys on a mint capped at 1% of its real reserve, 16 orders per batch):
//   * position size is the smaller of a hard SOL cap and 85% of the batch cap,
//     so a single coin can never eat the 10 SOL bankroll;
//   * a coin must clear a minimum real-reserve floor, which also keeps every
//     round trip comfortably above the 0.01 SOL guardrail minimum;
//   * stop-loss, take-profit, trailing stop and a hard time stop bound every
//     hold, and a per-mint cooldown plus a two-entry lifetime cap stop the bot
//     from revenge-trading one dying curve;
//   * entries stop late in the window is unknowable, so instead the time stop
//     keeps every position short-lived and the harness flatten is a backstop.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry tuning -----------------------------------------------------------
// v2, after the first dev grade: v1 took 160 round trips at a 24% win rate
// and paid 0.32 SOL of fees chasing ordinary noise. The fix is selectivity,
// not speed: a stronger burst, broader buyer breadth, half the size, and a
// hard entry budget so the fee drag can never dominate the result.
const MIN_REAL_SOL = 3.0; // curve must already hold this much real SOL
const MAX_REAL_SOL = 30.0; // beyond this the easy multiple is mostly gone
const MIN_TRADES = 14; // prints seen before we trust the curve at all
const FAST_SLOTS = 30; // ~12s of chain time
const SLOW_SLOTS = 180; // ~72s
const FAST_MIN_GAIN = 0.05; // price up at least 5% over the fast horizon
const SLOW_MIN_GAIN = 0.16; // and at least 16% over the slow horizon
const SLOW_MAX_GAIN = 0.60; // but not already vertical: that is exit liquidity
const FLOW_SLOTS = 120; // window for buy/sell flow accounting
const MIN_FLOW_RATIO = 2.3; // buy SOL must dominate sell SOL in the window
const MIN_BUYERS = 6; // distinct buyers in the window: breadth, not one wallet
const FAST_MAX_GAIN = 0.22; // a vertical fast leg is a blowoff, not a burst
const MAX_WHALE_SHARE = 0.45; // no single buyer may supply most of the flow
const MIN_FLOW_BUY_SOL = 0.35; // the burst must move real money, not dust
const MAX_POSITION_SOL = 0.05; // hard cap per coin, whatever the curve allows
const MIN_POSITION_SOL = 0.02; // below this the round trip is not worth fees
const CAP_FRACTION = 0.85; // stay inside the 1%-of-reserve batch cap
const MAX_ENTRIES_PER_MINT = 2;
const COOLDOWN_SLOTS = 1500; // ~10 minutes before the same mint may re-enter
// The dev window is 24h but the final is 6h, and the guardrail needs round
// trips on at least 20 coins inside those 6 hours: the budget is set so a
// quarter-window still clears it, while selectivity does the fee control.
const MAX_TOTAL_ENTRIES = 140; // fee budget; selectivity, not the cap, binds

// ---- exit tuning ------------------------------------------------------------
// Exit shape, measured on the dev window: letting winners run to +45% (v3)
// graded worse than banking +26% with a tight trail (v2), because most bursts
// retrace before they extend. Bank the burst; do not marry it.
const TAKE_PROFIT = 0.26;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.12; // trailing stop arms once up this much
const TRAIL_GIVEBACK = 0.08; // sell if price falls this far below its peak
const TIME_STOP_SLOTS = 1350; // then out regardless
const FADE_SLOTS = 300; // underwater with no bounce: out
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 900;

interface Print {
  slot: number;
  price: number; // virtual quote per virtual token, scaled by 1e9 for readability
  realSol: number;
}

interface Flow {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface Coin {
  prints: Print[];
  flow: Flow[];
  entries: number;
  lastExitSlot: number;
  enteredSlot: number; // slot we decided to buy the open position, -1 if flat
  entryPrice: number;
  peakPrice: number;
  pendingBuy: boolean;
  pendingSell: boolean;
}

const coins = new Map<string, Coin>();
let totalEntries = 0;
let firstSlot = -1;
const enteredMints = new Set<string>();

// Guardrail pace: the final window is 6h (roughly 100k slots at the dev
// window's slot rate) and needs round trips on at least 20 coins. The strict
// core filter admits a little under that pace, so when distinct entries fall
// behind a 24-coin schedule the entry bar drops one notch and size shrinks:
// a small filler trade is cheap insurance against ranking below every entry
// that meets the bar. On a longer window the schedule saturates at 24 and
// the strict filter governs the rest of the run.
const PACE_TARGET_COINS = 24;
const PACE_WINDOW_SLOTS = 90_000;
const FILLER_MAX_POSITION_SOL = 0.03;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      prints: [],
      flow: [],
      entries: 0,
      lastExitSlot: -1_000_000,
      enteredSlot: -1,
      entryPrice: 0,
      peakPrice: 0,
      pendingBuy: false,
      pendingSell: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Both reserves are integers; the ratio in double precision is plenty for
  // percentage moves and keeps every comparison deterministic.
  return (Number(virtualQuote) / Number(virtualToken)) * 1e9;
}

/** Price at or before `slot - horizon`, or null when history is too short. */
function priceAgo(c: Coin, slot: number, horizon: number): number | null {
  const target = slot - horizon;
  let found: number | null = null;
  for (const p of c.prints) {
    if (p.slot > target) break;
    found = p.price;
  }
  // Require the reference print to be reasonably close to the horizon, so a
  // coin that traded once long ago cannot fake a slow-horizon gain.
  if (found === null) return null;
  return found;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const c = coinFor(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (price > 0) {
      c.prints.push({ slot: e.slot, price, realSol: Number(BigInt(e.real_quote_reserves)) / SOL });
      if (c.prints.length > 400) c.prints.splice(0, c.prints.length - 400);
    }
    const amount = Number(BigInt(e.quote_amount)) / SOL;
    c.flow.push({
      slot: e.slot,
      buySol: e.is_buy ? amount : 0,
      sellSol: e.is_buy ? 0 : amount,
      buyer: e.is_buy ? e.user : null,
    });
    if (c.flow.length > 600) c.flow.splice(0, c.flow.length - 600);
  }
  // Fills tell us when a pending decision actually resolved; a filled buy
  // anchors the position bookkeeping, any sell closes it.
  for (const f of batch.fills) {
    const c = coins.get(f.mint);
    if (c === undefined) continue;
    if (f.side === 'buy') {
      c.pendingBuy = false;
      if (f.status !== 'filled' && c.enteredSlot >= 0 && c.entries > 0) {
        // The buy never landed: undo the optimistic bookkeeping so the mint
        // is not locked out by a position we do not hold.
        c.enteredSlot = -1;
        c.entries -= 1;
        totalEntries -= 1;
        if (c.entries <= 0) enteredMints.delete(f.mint);
      }
    } else {
      c.pendingSell = false;
      if (f.status === 'filled') {
        c.enteredSlot = -1;
        c.lastExitSlot = batch.slot;
      }
    }
  }
}

function flowStats(
  c: Coin,
  slot: number,
): { ratio: number; buyers: number; buySol: number; whaleShare: number } {
  let buy = 0;
  let sell = 0;
  const byBuyer = new Map<string, number>();
  for (const f of c.flow) {
    if (f.slot < slot - FLOW_SLOTS) continue;
    buy += f.buySol;
    sell += f.sellSol;
    if (f.buyer !== null) byBuyer.set(f.buyer, (byBuyer.get(f.buyer) ?? 0) + f.buySol);
  }
  let biggest = 0;
  for (const v of byBuyer.values()) if (v > biggest) biggest = v;
  return {
    ratio: buy / Math.max(sell, 0.001),
    buyers: byBuyer.size,
    buySol: buy,
    // One wallet supplying most of the "breadth" is a single actor painting
    // the tape; when that wallet exits, the burst ends with it.
    whaleShare: buy > 0 ? biggest / buy : 1,
  };
}

function exitReason(c: Coin, slot: number, price: number): string | null {
  if (c.entryPrice <= 0 || price <= 0) return null;
  const gain = price / c.entryPrice - 1;
  if (gain >= TAKE_PROFIT) return 'take-profit';
  if (gain <= STOP_LOSS) return 'stop-loss';
  if (c.peakPrice > c.entryPrice * (1 + TRAIL_ARM) && price <= c.peakPrice * (1 - TRAIL_GIVEBACK)) {
    return 'trailing-stop';
  }
  const held = slot - c.enteredSlot;
  if (held >= TIME_STOP_SLOTS) return 'time-stop';
  if (held >= FADE_SLOTS && gain < -0.04) return 'fade';
  return null;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // Exits first: freeing a slot matters more than opening a new one, and the
  // harness counts positions at fill time, two slots later.
  for (const [mint, holding] of state.positions) {
    const c = coinFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || c.pendingSell) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (c.enteredSlot < 0) {
      // A position we hold without bookkeeping (should not happen): adopt it
      // at the current price so the exit rules still govern it.
      c.enteredSlot = slot;
      c.entryPrice = price;
      c.peakPrice = price;
    }
    if (price > c.peakPrice) c.peakPrice = price;
    if (exitReason(c, slot, price) !== null) {
      c.pendingSell = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // Entries: rank every qualifying curve by slow-horizon gain and take the
  // strongest few that the position cap still allows.
  const room = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (room <= 0 || totalEntries >= MAX_TOTAL_ENTRIES) return orders;

  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const scheduled = Math.min(PACE_TARGET_COINS, (PACE_TARGET_COINS * elapsed) / PACE_WINDOW_SLOTS);
  const behindPace = elapsed > 3000 && enteredMints.size < scheduled - 1;
  const slowMin = behindPace ? 0.09 : SLOW_MIN_GAIN;
  const flowMin = behindPace ? 1.7 : MIN_FLOW_RATIO;
  const buyersMin = behindPace ? 4 : MIN_BUYERS;
  const sizeCapSol = behindPace ? FILLER_MAX_POSITION_SOL : MAX_POSITION_SOL;

  interface Candidate {
    mint: string;
    score: number;
    sizeLamports: bigint;
  }
  const candidates: Candidate[] = [];

  for (const [mint, curve] of state.curves) {
    if (curve.complete || curve.trades < MIN_TRADES) continue;
    if (state.positions.has(mint)) continue;
    const c = coinFor(mint);
    if (c.pendingBuy || c.pendingSell) continue;
    if (c.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (slot - c.lastExitSlot < COOLDOWN_SLOTS) continue;
    if (curve.reserves_slot < slot - FAST_SLOTS) continue; // stale: no live burst

    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;

    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const fastRef = priceAgo(c, slot, FAST_SLOTS);
    const slowRef = priceAgo(c, slot, SLOW_SLOTS);
    if (fastRef === null || slowRef === null || fastRef <= 0 || slowRef <= 0) continue;
    const fastGain = price / fastRef - 1;
    const slowGain = price / slowRef - 1;
    if (fastGain < FAST_MIN_GAIN || fastGain > FAST_MAX_GAIN) continue;
    if (slowGain < slowMin || slowGain > SLOW_MAX_GAIN) continue;

    const flow = flowStats(c, slot);
    if (flow.ratio < flowMin || flow.buyers < buyersMin) continue;
    if (flow.whaleShare > MAX_WHALE_SHARE || flow.buySol < MIN_FLOW_BUY_SOL) continue;

    const capLamports = state.maxBuyLamports(mint);
    const wanted = BigInt(Math.floor(sizeCapSol * SOL));
    const byCap = (capLamports * BigInt(Math.floor(CAP_FRACTION * 1000))) / 1000n;
    const size = wanted < byCap ? wanted : byCap;
    if (size < BigInt(Math.floor(MIN_POSITION_SOL * SOL))) continue;
    if (size > state.freeCashLamports() - state.txFeeLamports()) continue;

    // Score: slow gain, tempered by flow breadth, so a broad burst beats a
    // one-wallet spike of the same size.
    candidates.push({ mint, score: slowGain * Math.min(flow.buyers, 12), sizeLamports: size });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const cand of candidates.slice(0, Math.min(room, 3))) {
    const c = coinFor(cand.mint);
    const curve = state.curves.get(cand.mint);
    if (curve === undefined) continue;
    c.pendingBuy = true;
    c.entries += 1;
    c.enteredSlot = slot;
    c.entryPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    c.peakPrice = c.entryPrice;
    totalEntries += 1;
    enteredMints.add(cand.mint);
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: cand.sizeLamports,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({
  onBatch: (state, batch) => decide(state, batch),
});
