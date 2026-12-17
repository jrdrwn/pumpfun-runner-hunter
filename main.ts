// Runner-hunting paper bot for the Pump.fun 6H replay.
//
// Economics first: a round trip costs roughly 3% in curve + tx fees, and the
// average momentum long loses money before fees, so scalping cannot win.
// This bot only buys coins that have already proven exceptional early
// strength (a large multiple of their creation price within the first
// minutes, sustained buy pressure from several distinct buyers, and enough
// real SOL in the curve that the 1%-of-reserve order cap still allows a
// meaningful size). Everything else is left alone.
//
// Exits are asymmetric: a hard stop cuts losers fast, while a wide trailing
// stop lets a genuine runner keep running. A time stop frees the slot when
// a coin goes nowhere, because only five positions may be open at once.
//
// The guardrail needs round trips on at least 20 distinct coins, so if the
// strict filters have not produced enough entries deep into the window,
// they relax in steps and size shrinks with them: filler entries are kept
// tiny so their expected fee drag stays small next to one runner's payoff.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SLOT_MS = 400; // approximate; only used to reason about ages in slots
const MIN = 60_000 / SLOT_MS; // slots per minute (~150)

interface TradeMark {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Coin {
  createdSlot: number | null;
  initPrice: number; // virtual quote / virtual token at first sight
  peakMult: number;
  lastSlot: number;
  recent: TradeMark[]; // trades inside the pressure window
  entered: boolean;
}

interface HoldingInfo {
  entrySlot: number;
  peakRatio: number; // best mark value / cost seen
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, HoldingInfo>();
const sellPending = new Set<string>();
let firstSlot: number | null = null;
let entriesTaken = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, initPrice: 0, peakMult: 1, lastSlot: slot, recent: [], entered: false };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin, slot: number): void {
  const cutoff = slot - 4 * MIN;
  let i = 0;
  while (i < c.recent.length && c.recent[i].slot < cutoff) i++;
  if (i > 0) c.recent.splice(0, i);
}

interface Pressure {
  buyVol: number;
  sellVol: number;
  buyTrades: number;
  buyers: number;
}

function pressure(c: Coin): Pressure {
  let buyVol = 0;
  let sellVol = 0;
  let buyTrades = 0;
  const buyers = new Set<string>();
  for (const t of c.recent) {
    if (t.buy) {
      buyVol += t.sol;
      buyTrades++;
      buyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
  }
  return { buyVol, sellVol, buyTrades, buyers: buyers.size };
}

// Filter tiers. Tier 0 is the real strategy; tiers 1-2 exist only to reach
// the 20-coin guardrail if the window produced too few true runners.
interface Tier {
  minMult: number;
  maxMult: number;
  minRealSol: number;
  minBuyTrades: number;
  minBuyers: number;
  minBuySellRatio: number;
  baseSizeSol: number;
  maxSizeSol: number;
}

const TIERS: Tier[] = [
  { minMult: 1.5, maxMult: 2.8, minRealSol: 5, minBuyTrades: 14, minBuyers: 10, minBuySellRatio: 3.0, baseSizeSol: 0.08, maxSizeSol: 0.22 },
  { minMult: 1.25, maxMult: 3.5, minRealSol: 3, minBuyTrades: 10, minBuyers: 7, minBuySellRatio: 2.0, baseSizeSol: 0.025, maxSizeSol: 0.07 },
  { minMult: 1.15, maxMult: 4.0, minRealSol: 2, minBuyTrades: 8, minBuyers: 5, minBuySellRatio: 1.6, baseSizeSol: 0.02, maxSizeSol: 0.04 },
];

function activeTier(elapsedSlots: number): number {
  if (entriesTaken >= 24) return 0;
  if (elapsedSlots > 38_000) return 2;
  if (elapsedSlots > 22_000) return 1;
  return 0;
}

function maybeEnter(state: BotState, mint: string, slot: number, orders: OrderInput[]): void {
  if (orders.length >= 4) return;
  if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 5) return;
  if (entriesTaken >= 30) return;

  const curve = state.curves.get(mint);
  const coin = coins.get(mint);
  if (!curve || !coin || curve.complete || coin.entered) return;
  if (state.positions.has(mint)) return;
  if (coin.createdSlot === null || coin.initPrice <= 0) return;

  const age = slot - coin.createdSlot;
  if (age < 10 || age > 3 * MIN) return; // too new to judge, or no longer "early"
  if (slot - coin.lastSlot > 60) return; // must be actively trading

  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return;
  const mult = price / coin.initPrice;
  const realSol = Number(curve.real_quote_reserves) / 1e9;

  const tier = TIERS[activeTier(firstSlot === null ? 0 : slot - firstSlot)];
  if (mult < tier.minMult || mult > tier.maxMult) return;
  if (realSol < tier.minRealSol) return;
  // Still near its peak: entering a coin already 40% off its high is
  // catching the dump, not the runner.
  if (mult < coin.peakMult * 0.78) return;

  prune(coin, slot);
  const p = pressure(coin);
  if (p.buyTrades < tier.minBuyTrades || p.buyers < tier.minBuyers) return;
  if (p.buyVol < tier.minBuySellRatio * Math.max(p.sellVol, 0.05)) return;
  if (p.buyVol < 4) return; // real money must be chasing it

  const cap = state.maxBuyLamports(mint);
  if (cap < 12_000_000n) return; // below the 0.01 SOL round-trip floor, with margin

  // Size scales with proven strength, never past 90% of the reserve cap.
  const strength = Math.min(2.2, 0.6 + 0.35 * Math.log2(mult) + 0.15 * Math.min(3, p.buyVol / Math.max(p.sellVol, 0.05) - 1));
  let sizeSol = Math.min(tier.maxSizeSol, tier.baseSizeSol * strength);
  let lamports = BigInt(Math.floor(sizeSol * 1e9));
  const capUse = (cap * 90n) / 100n;
  if (lamports > capUse) lamports = capUse;
  if (lamports < 12_000_000n) return;
  if (lamports + state.txFeeLamports() > state.freeCashLamports()) return;

  coin.entered = true;
  entriesTaken++;
  holdings.set(mint, { entrySlot: slot, peakRatio: 1 });
  orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 1500 });
}

function maybeExit(state: BotState, slot: number, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    if (sellPending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || pos.cost_lamports === 0n) continue;

    const markValue = price * Number(pos.token_amount);
    const ratio = markValue / Number(pos.cost_lamports);
    const info = holdings.get(mint) ?? { entrySlot: slot, peakRatio: 1 };
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    holdings.set(mint, info);

    const held = slot - info.entrySlot;
    const coin = coins.get(mint);
    const quietFor = coin ? slot - coin.lastSlot : 0;

    let sell = false;
    if (ratio <= 0.85) sell = true; // hard stop: thesis broken
    else if (info.peakRatio >= 1.25 && ratio <= info.peakRatio * 0.85) sell = true; // trailing stop
    else if (info.peakRatio >= 2.0 && ratio <= info.peakRatio * 0.7) sell = true; // tighter once huge
    else if (held > 8 * MIN && ratio < 1.15) sell = true; // time stop: going nowhere
    else if (held > 30 * MIN) sell = true; // hard time cap, free the slot
    else if (quietFor > 6 * MIN && ratio < 1.1) sell = true; // dead coin, salvage what's left

    if (sell) {
      sellPending.add(mint);
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const touched: string[] = [];

    for (const f of batch.fills) {
      if (f.side === 'sell') {
        sellPending.delete(f.mint);
        if (f.status === 'filled') holdings.delete(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // A refused entry may be retried later if the coin still qualifies.
        const c = coins.get(f.mint);
        if (c) {
          c.entered = false;
          entriesTaken = Math.max(0, entriesTaken - 1);
        }
        holdings.delete(f.mint);
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.initPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.lastSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        if (c.initPrice <= 0) {
          c.initPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        }
        c.lastSlot = e.slot;
        c.recent.push({
          slot: e.slot,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          buy: e.is_buy,
          user: e.user,
        });
        const curve = state.curves.get(e.mint);
        if (curve && c.initPrice > 0) {
          const mult = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / c.initPrice;
          if (mult > c.peakMult) c.peakMult = mult;
        }
        touched.push(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    maybeExit(state, batch.slot, orders);
    for (const mint of touched) maybeEnter(state, mint, batch.slot, orders);

    // Bound memory: forget stale coins we never entered.
    if (coins.size > 4000) {
      for (const [mint, c] of coins) {
        if (!c.entered && batch.slot - c.lastSlot > 30 * MIN) coins.delete(mint);
        if (coins.size <= 3000) break;
      }
    }
    return orders.slice(0, 16);
  },
});
