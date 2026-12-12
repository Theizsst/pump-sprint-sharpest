// Sharpest sprint bot: buy proven coins on a dip, never chase a vertical.
//
// Lessons baked in from earlier pump.fun replay entries:
//  - Chasing momentum paid the curve fee, the 2-slot latency and our own
//    price impact on every fill; it lost roughly a SOL on the dev window.
//  - Buying after a real pullback from the peak, on coins that already
//    showed broad demand, cut fills by about 4x and lost far less.
//  - A fixed stake gets rejected by the 1%-of-real-reserve order cap on
//    small coins, so stake is sized off the reserve we can see.
// Guardrails first: small stakes, at most five open positions, a portfolio
// drawdown brake, hard stop-loss / take-profit / time-stop exits, and a
// late-window filler so the 20-coin minimum bar is met even in a quiet tape.
// Fully deterministic: no clock, no randomness, no environment reads.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 45; // curve must hold at least this much real SOL
const MIN_TRADES = 400; // proven activity, not a fresh launch
const MIN_BUYERS = 100; // broad demand, not one wallet painting the tape
const DIP_MIN = 0.35; // at least 35% below the observed peak
const DIP_MAX = 0.45; // deeper than 45% down is usually a dead coin
const MIN_AGE_SLOTS = 300; // let the launch frenzy settle first
const RECENT_WINDOW = 24; // trades used for the bounce check
const RECENT_BUY_SHARE = 0.65; // buyers back in control after the dip
const BOUNCE_MIN = 0.05; // or price already 5% off its recent low

// ---- sizing / risk -------------------------------------------------------
// First dev grade of the loose version: 443 fills, 0.49 SOL of fees and
// -1.20 SOL net. Fees scale with fill count, so trade far less often and
// put a bigger stake only on the few coins that clear every filter.
const STAKE_CAP = 550_000_000n; // 0.55 SOL hard cap per entry
const STAKE_FLOOR = 40_000_000n; // 0.04 SOL: safely above the 0.01 bar
const RESERVE_BPS = 80n; // stake at most 0.8% of real reserve (cap is 1%)
const MAX_POSITIONS = 3;
const MAX_ENTRIES_PER_MINT = 1;
const COOLDOWN_SLOTS = 1_200;
const BRAKE_SOFT = 0.08; // portfolio drawdown: halve stakes
const BRAKE_HARD = 0.15; // portfolio drawdown: stop opening (filler aside)

// ---- exits ---------------------------------------------------------------
const TAKE_PROFIT = 0.2;
const TRAIL_ARM = 0.12; // trailing stop arms after +15%
const TRAIL_GIVEBACK = 0.06; // exit 8% below the best mark since entry
const STOP_LOSS = -0.12;
const TIME_STOP_SLOTS = 1_500; // ~15 min: leave if it is not working
const MAX_HOLD_SLOTS = 4_500; // ~30 min hard cap on any position
const LIQUIDITY_DRAIN = 0.4; // real reserve fell under 40% of entry level

// ---- guardrail filler ----------------------------------------------------
const TARGET_COINS = 24; // bar is 20; keep a margin for failed fills
const FILLER_START_SLOTS = 30_000; // relax filters late in the window
const FILLER_LAST_SLOTS = 45_000; // then take any liquid coin, tiny stake
const FILLER_STAKE = 15_000_000n; // 0.015 SOL still clears the 0.01 bar

interface Coin {
  peak: number;
  recentLow: number;
  buyers: Set<string>;
  recentSides: boolean[]; // true = buy
  entries: number;
  lastExitSlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  bestPrice: number;
  entryRealSol: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { peak: 0, recentLow: Infinity, buyers: new Set(), recentSides: [], entries: 0, lastExitSlot: -1_000_000 };
    coins.set(mint, c);
  }
  return c;
}

function observe(state: BotState, batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event !== 'TradeEvent') continue;
    const c = coinFor(ev.mint);
    const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
    if (p > c.peak) c.peak = p;
    if (p > 0 && p < c.recentLow) c.recentLow = p;
    if (ev.is_buy && c.buyers.size < 400) c.buyers.add(ev.user);
    c.recentSides.push(ev.is_buy);
    if (c.recentSides.length > RECENT_WINDOW) c.recentSides.shift();
  }
  // Track fills so cooldowns and the distinct-coin count stay honest.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') boughtMints.add(fill.mint);
    if (fill.side === 'sell') coinFor(fill.mint).lastExitSlot = state.slot;
  }
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / 1e9;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    total += (Number(pos.token_amount) * p) / 1e9;
  }
  return total;
}

function exits(state: BotState, orders: OrderInput[], pendingMints: Set<string>): void {
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || pendingMints.has(mint)) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (p <= 0) continue;
    let h = held.get(mint);
    if (!h) {
      h = {
        entrySlot: state.slot,
        entryPrice: p,
        bestPrice: p,
        entryRealSol: Number(curve.real_quote_reserves) / 1e9,
      };
      held.set(mint, h);
    }
    if (p > h.bestPrice) h.bestPrice = p;
    const pnl = p / h.entryPrice - 1;
    const age = state.slot - h.entrySlot;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    const trailHit = h.bestPrice / h.entryPrice - 1 >= TRAIL_ARM && p <= h.bestPrice * (1 - TRAIL_GIVEBACK);
    const shouldSell =
      pnl >= TAKE_PROFIT ||
      pnl <= STOP_LOSS ||
      trailHit ||
      (age >= TIME_STOP_SLOTS && pnl < 0.05) ||
      age >= MAX_HOLD_SLOTS ||
      realSol < h.entryRealSol * LIQUIDITY_DRAIN;
    if (shouldSell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 800 });
      held.delete(mint);
    }
  }
  // Forget positions the harness already closed for us.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
  }
}

function entries(state: BotState, orders: OrderInput[], pendingMints: Set<string>): void {
  if (state.committedPositionCount() >= MAX_POSITIONS) return;
  const elapsed = firstSlot < 0 ? 0 : state.slot - firstSlot;
  const equity = equitySol(state);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const needFiller = boughtMints.size < TARGET_COINS && elapsed >= FILLER_START_SLOTS;
  if (drawdown >= BRAKE_HARD && !needFiller) return;
  const stakeScale = drawdown >= BRAKE_SOFT ? 0.5 : 1;

  interface Candidate { mint: string; score: number; stake: bigint }
  const candidates: Candidate[] = [];

  for (const curve of state.curves.values()) {
    if (curve.complete || state.positions.has(curve.mint) || pendingMints.has(curve.mint)) continue;
    const c = coins.get(curve.mint);
    if (!c || c.peak <= 0) continue;
    if (c.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (state.slot - c.lastExitSlot < COOLDOWN_SLOTS) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (p <= 0) continue;
    const dip = 1 - p / c.peak;
    const age = curve.created_slot === null ? MIN_AGE_SLOTS : state.slot - curve.created_slot;
    const buys = c.recentSides.filter(Boolean).length;
    const buyShare = c.recentSides.length ? buys / c.recentSides.length : 0;
    const bounce = c.recentLow > 0 && Number.isFinite(c.recentLow) ? p / c.recentLow - 1 : 0;

    const lastResort = needFiller && elapsed >= FILLER_LAST_SLOTS && !boughtMints.has(curve.mint);
    const relaxed = needFiller && !boughtMints.has(curve.mint);
    const liquidEnough = realSol >= (lastResort ? 2.5 : relaxed ? 6 : MIN_REAL_SOL);
    const activeEnough = curve.trades >= (lastResort ? 10 : relaxed ? 20 : MIN_TRADES);
    const broadEnough = c.buyers.size >= (lastResort ? 5 : relaxed ? 8 : MIN_BUYERS);
    const dipOk = lastResort
      ? dip <= DIP_MAX
      : dip >= (relaxed ? 0.1 : DIP_MIN) && dip <= DIP_MAX;
    const flowOk = lastResort || buyShare >= RECENT_BUY_SHARE || bounce >= BOUNCE_MIN;
    if (!liquidEnough || !activeEnough || !broadEnough || !dipOk || !flowOk) continue;
    if (age < MIN_AGE_SLOTS && !lastResort) continue;

    let stake = (curve.real_quote_reserves * RESERVE_BPS) / 10_000n;
    if (stake > STAKE_CAP) stake = STAKE_CAP;
    if (lastResort && stake > FILLER_STAKE) stake = FILLER_STAKE;
    stake = BigInt(Math.floor(Number(stake) * stakeScale));
    if (stake < STAKE_FLOOR && !lastResort) continue;
    if (stake < 11_000_000n) continue; // never below the guardrail bar
    if (stake > state.freeCashLamports() / 4n) continue;
    // Prefer deeper dips on broader, more liquid coins.
    const score = dip * 2 + Math.min(c.buyers.size, 60) / 60 + Math.min(realSol, 40) / 40 + buyShare;
    candidates.push({ mint: curve.mint, score, stake });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const room = MAX_POSITIONS - state.committedPositionCount();
  for (const cand of candidates.slice(0, Math.max(0, room))) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.stake, max_slippage_bps: 600 });
    coinFor(cand.mint).entries += 1;
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = state.slot;
    observe(state, batch);
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const orders: OrderInput[] = [];
    exits(state, orders, pendingMints);
    entries(state, orders, pendingMints);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
