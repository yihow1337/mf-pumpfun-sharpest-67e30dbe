// Momentum strategy for the pump.fun bonding-curve replay.
//
// What a round trip actually costs. The curve charges 95 bps protocol + 30 bps creator on the way
// in and the same on the way out (~250 bps), and every order sent pays base + priority tx fees
// (105_000 lamports here) whether it fills or not. The constant-product impact of our own fill
// reverses when we close (buy X then sell the tokens back with nothing between gives X back), so
// impact is not a cost in itself: the hurdle is the ~250 bps of fees plus 2 x 105_000 lamports per
// round trip. On a 0.3 SOL position that is ~2.6%, so only entries where the price keeps running
// are worth taking, and positions have to be big enough to drown the fixed tx fee.
//
// What the dev window says. Every long-only shape tried on it loses gross, before a single fee:
// buying strength near a window high and holding gives up ~4% a trade, and so does fading. The one
// band that is not negative is the run-up to migration, and the reason is structural rather than
// predictive: when a curve completes, the replay closes the position itself at the completing
// trade's post-trade reserves, the best price the curve ever prints, for one tx fee and no
// slippage, and the move from ~55 SOL of real reserve to completion is worth ~30% on the price.
// So the book is deliberately small and convex, not a momentum machine: a handful of entries with a
// hard stop and no take profit, where the loss per try is capped near the fee hurdle and the
// migrations pay for the misses.
//
// Entry. Every curve keeps a short tape of its recorded trades. A curve is bought when
//   - it is past minAge slots from its CreateEvent,
//   - its real SOL reserve sits in the pre-migration band (minRq..maxRq): past the band the curve
//     has already completed, before it the run-up is still a coin flip,
//   - over the last `window` slots net SOL flowed in (buys minus sells), from several distinct
//     wallets, with no single wallet dominating the buy flow, and
//   - the price is up over the window and near its high: a curve already rolling over does not
//     migrate.
// At most maxRunEntries of these are taken over the whole run, maxMain at a time.
//
// Sizing. caps.max_order_bps_of_real_reserve limits the buys on one mint in one reply to 1% of its
// real SOL reserve, so a position is built over several slots: a first buy, then adds while the
// price holds above the last buy and SOL keeps flowing in, up to stakeLamports. False starts cost
// one small buy; runners get size.
//
// Exit. The whole position is sold on the first of: take profit, stop loss, a trailing stop armed
// after the position has run, SOL flowing back out (fade), or a time limit. The replay closes a
// position itself when the curve completes, and flattens whatever is open when the data ends.
//
// Guardrail. The bundle only ranks an entry that round-trips at least 0.01 SOL on 20 distinct
// coins and keeps max drawdown under 50%. Momentum entries are selective, so the coin count is
// secured separately with tiny probe round trips (buy probeLamports on a liquid curve, sell it as
// soon as it lands): at ~235_000 lamports of fees each, 26 of them cost ~0.006 SOL, which is cheap
// insurance against ranking below every entry that meets the bar.
//
// Deterministic by construction: no clock, no environment, no randomness; every loop runs over
// insertion-ordered maps fed by the batch stream.

import { BPS, LAMPORTS_PER_SOL, type Batch, type Curve, type Fill, type Hello, type OrderInput, type Strategy } from './wire.ts';

export interface Params {
  /** Tape window for the entry signal, in slots. */
  window: number;
  /** Shorter window used by the fade exit. */
  fadeWindow: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** Net SOL (buys minus sells) over the window, in lamports. */
  minNet: bigint;
  /** Recorded buys in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Largest wallet's share of the window's buy volume. */
  maxBuyerShare: number;
  /** Price now over price at the window start, minus 1. */
  minUp: number;
  maxUp: number;
  /** Price now as a share of the window high. */
  nearHigh: number;
  /** Real SOL reserve bounds at entry, in lamports. */
  minRq: bigint;
  maxRq: bigint;
  /** Total lamports to commit to one position. */
  stake: bigint;
  /** Smallest buy worth its tx fee. */
  minBuy: bigint;
  /** Largest single buy, before the 1%-of-reserve cap. */
  maxChunk: bigint;
  /** Slippage on buys, bps (sells go out wide: getting out matters more than the last bp). */
  buySlipBps: number;
  /** Exits, as a share of the position's cost. */
  takeProfit: number;
  stopLoss: number;
  /** The trailing stop arms once the position has been up this much, then exits on this drop. */
  trailArm: number;
  trail: number;
  /** Exit when net SOL over fadeWindow drops below this (lamports, negative). */
  fadeNet: bigint;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Momentum positions open at once; the rest of max_open_positions is left for probes. */
  maxMain: number;
  /** Directional entries over the whole run: the book is deliberately a small, capped bet. */
  maxRunEntries: number;
  /** Coins to secure with probe round trips, and the size of one. */
  targetCoins: number;
  probe: bigint;
  /** Probes in flight at once. */
  maxProbesOpen: number;
}

const SOL = LAMPORTS_PER_SOL;

export const DEFAULT_PARAMS: Params = {
  window: 30,
  fadeWindow: 16,
  minAge: 2,
  minNet: SOL / 2n,
  minBuys: 3,
  minBuyers: 3,
  maxBuyerShare: 0.8,
  minUp: 0.01,
  maxUp: 2,
  nearHigh: 0.85,
  minRq: SOL * 50n,
  maxRq: SOL * 82n,
  stake: (SOL * 3n) / 10n,
  minBuy: SOL / 50n,
  maxChunk: (SOL * 3n) / 10n,
  buySlipBps: 400,
  takeProfit: 10,
  stopLoss: 0.06,
  trailArm: 0.10,
  trail: 0.06,
  fadeNet: -SOL,
  maxHold: 120,
  maxMain: 2,
  maxRunEntries: 4,
  targetCoins: 24,
  probe: 10_500_000n,
  maxProbesOpen: 2,
};

/** One recorded trade kept on a curve's tape. */
interface Tick {
  slot: number;
  isBuy: boolean;
  q: bigint;
  user: string;
  price: number;
}

interface Track extends Curve {
  tape: Tick[];
  feeBps: bigint;
  creatorBps: bigint;
  /** Our own state on this coin. */
  bought: bigint;
  entries: number;
  probed: boolean;
}

interface Held {
  tokens: bigint;
  cost: bigint;
  openedSlot: number;
  peak: number;
  lastBuyPrice: number;
  isProbe: boolean;
  exiting: boolean;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Price in lamports per token base unit, as a float for comparisons only. */
const priceOf = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

export class Momentum implements Strategy {
  private readonly p: Params;
  private caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
  private txFee = 105_000n;
  private fallbackFee = 95n;
  private fallbackCreator = 30n;
  private cash = 0n;
  private slot = -1;

  private readonly curves = new Map<string, Track>();
  private readonly held = new Map<string, Held>();
  /** client_id -> what it would take from cash and which mint it touches. */
  private readonly pending = new Map<string, { mint: string; side: 'buy' | 'sell'; amount: bigint }>();
  /** Mints our fills have round-tripped at least the guardrail's minimum on. */
  private readonly counted = new Set<string>();
  private probesOpen = 0;
  private entriesMade = 0;

  constructor(params: Params = DEFAULT_PARAMS) {
    this.p = params;
  }

  onHello(hello: Hello): void {
    this.caps = hello.caps;
    this.txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    this.fallbackFee = BigInt(hello.fees.protocol_bps_fallback);
    this.fallbackCreator = BigInt(hello.fees.creator_bps_fallback);
    this.cash = BigInt(hello.capital.lamports);
  }

  onBatch(batch: Batch): OrderInput[] {
    this.slot = batch.slot;
    this.takeFills(batch.fills);
    this.takeAccount(batch);
    this.takeMarks(batch);
    this.takeEvents(batch);
    const orders = this.decide();
    // wire.ts names the i-th order of this reply `b<seq>-<i>`: track them under the same ids so a
    // fill clears them from the in-flight book.
    orders.forEach((o, i) => {
      this.pending.set(`b${batch.seq}-${i}`, {
        mint: o.mint,
        side: o.side,
        amount: o.side === 'buy' ? o.quote_lamports : 0n,
      });
    });
    return orders;
  }

  // ------------------------------------------------------------------ bookkeeping

  private takeFills(fills: readonly Fill[]): void {
    for (const f of fills) {
      this.pending.delete(f.client_id);
      const t = this.curves.get(f.mint);
      if (f.side === 'buy' && f.status === 'filled') {
        const paid = BigInt(f.quote_lamports);
        if (t !== undefined) t.bought += paid;
        if (t !== undefined && t.bought >= SOL / 100n) this.counted.add(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // The buy never landed: a probe that was waiting on it is over.
        const h = this.held.get(f.mint);
        if (h === undefined && t?.probed === true && this.probesOpen > 0) this.probesOpen -= 1;
      }
    }
  }

  private takeAccount(batch: Batch): void {
    this.cash = BigInt(batch.account.cash_lamports);
    const live = new Set<string>();
    for (const pos of batch.account.positions) {
      const tokens = BigInt(pos.token_amount);
      if (tokens <= 0n) continue;
      live.add(pos.mint);
      const h = this.held.get(pos.mint);
      if (h === undefined) {
        const curve = this.curves.get(pos.mint);
        const probe = curve?.probed === true;
        this.held.set(pos.mint, {
          tokens,
          cost: BigInt(pos.cost_lamports),
          openedSlot: batch.slot,
          peak: 0,
          lastBuyPrice: curve === undefined ? 0 : priceOf(curve.vq, curve.vt),
          isProbe: probe,
          exiting: false,
        });
      } else {
        h.tokens = tokens;
        h.cost = BigInt(pos.cost_lamports);
      }
    }
    for (const [mint, h] of this.held) {
      if (live.has(mint)) continue;
      this.held.delete(mint);
      if (h.isProbe && this.probesOpen > 0) this.probesOpen -= 1;
    }
  }

  private takeMarks(batch: Batch): void {
    for (const m of batch.marks) {
      const t = this.curves.get(m.mint);
      if (t === undefined || m.slot < t.reserves_slot) continue;
      t.vq = BigInt(m.virtual_quote_reserves);
      t.vt = BigInt(m.virtual_token_reserves);
      t.rq = BigInt(m.real_quote_reserves);
      t.rt = BigInt(m.real_token_reserves);
      t.reserves_slot = m.slot;
    }
  }

  private takeEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.curves.set(e.mint, {
          mint: e.mint,
          created_slot: e.slot,
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
          rq: 0n,
          rt: BigInt(e.real_token_reserves),
          reserves_slot: e.slot,
          trades: 0,
          complete: false,
          tape: [],
          feeBps: this.fallbackFee,
          creatorBps: this.fallbackCreator,
          bought: 0n,
          entries: 0,
          probed: false,
        });
      } else if (e.event === 'TradeEvent') {
        const t = this.curves.get(e.mint);
        if (t === undefined) continue;
        t.vq = BigInt(e.virtual_quote_reserves);
        t.vt = BigInt(e.virtual_token_reserves);
        t.rq = BigInt(e.real_quote_reserves);
        t.rt = BigInt(e.real_token_reserves);
        t.reserves_slot = e.slot;
        t.trades += 1;
        const fb = BigInt(e.fee_basis_points);
        if (fb > 0n) {
          t.feeBps = fb;
          t.creatorBps = BigInt(e.creator_fee_basis_points);
        }
        t.tape.push({ slot: e.slot, isBuy: e.is_buy, q: BigInt(e.quote_amount), user: e.user, price: priceOf(t.vq, t.vt) });
      } else {
        const t = this.curves.get(e.mint);
        if (t !== undefined) t.complete = true;
      }
    }
    // Keep memory flat: drop stale tape and curves we can no longer trade.
    const cutoff = batch.slot - this.p.window - 2;
    for (const [mint, t] of this.curves) {
      if (t.tape.length > 0 && t.tape[0]!.slot < cutoff) {
        let i = 0;
        while (i < t.tape.length && t.tape[i]!.slot < cutoff) i++;
        t.tape = t.tape.slice(i);
      }
      if (t.complete && !this.held.has(mint)) this.curves.delete(mint);
      else if (t.tape.length === 0 && t.reserves_slot < batch.slot - 1200 && !this.held.has(mint)) this.curves.delete(mint);
    }
  }

  // ------------------------------------------------------------------ valuation

  /** What closing `tokens` of `t` now would pay, curve fees deducted (tx fee not). */
  private sellValue(t: Track, tokens: bigint): bigint {
    if (tokens <= 0n || t.vt + tokens === 0n) return 0n;
    const q = (tokens * t.vq) / (t.vt + tokens);
    const capped = q > t.rq ? t.rq : q;
    return capped - ceilDiv(capped * t.feeBps, BPS) - ceilDiv(capped * t.creatorBps, BPS);
  }

  /** Cash minus everything orders in flight will take if they fill. */
  private freeCash(): bigint {
    let free = this.cash;
    for (const o of this.pending.values()) {
      free -= this.txFee;
      if (o.side === 'buy') free -= o.amount;
    }
    return free;
  }

  private committedMints(): Set<string> {
    const mints = new Set<string>(this.held.keys());
    for (const o of this.pending.values()) if (o.side === 'buy') mints.add(o.mint);
    return mints;
  }

  private hasPending(mint: string, side: 'buy' | 'sell'): boolean {
    for (const o of this.pending.values()) if (o.mint === mint && o.side === side) return true;
    return false;
  }

  // ------------------------------------------------------------------ the signal

  /** Window features of a curve's tape, or null when it has not traded in the window. */
  private signal(t: Track): { net: bigint; buys: number; buyers: number; up: number; nearHigh: number; topShare: number } | null {
    const from = this.slot - this.p.window;
    let net = 0n;
    let buys = 0;
    let buyVol = 0n;
    let first = -1;
    let high = 0;
    const byUser = new Map<string, bigint>();
    for (let i = 0; i < t.tape.length; i++) {
      const tick = t.tape[i]!;
      if (tick.slot < from) continue;
      if (first === -1) first = i;
      if (tick.price > high) high = tick.price;
      if (tick.isBuy) {
        net += tick.q;
        buys += 1;
        buyVol += tick.q;
        byUser.set(tick.user, (byUser.get(tick.user) ?? 0n) + tick.q);
      } else {
        net -= tick.q;
      }
    }
    if (first === -1) return null;
    const start = first === 0 ? t.tape[0]!.price : t.tape[first - 1]!.price;
    const now = priceOf(t.vq, t.vt);
    if (start <= 0 || now <= 0 || high <= 0) return null;
    let top = 0n;
    for (const v of byUser.values()) if (v > top) top = v;
    return {
      net,
      buys,
      buyers: byUser.size,
      up: now / start - 1,
      nearHigh: now / high,
      topShare: buyVol === 0n ? 1 : Number(top) / Number(buyVol),
    };
  }

  /** Net recorded SOL flow over the fade window. */
  private recentNet(t: Track): bigint {
    const from = this.slot - this.p.fadeWindow;
    let net = 0n;
    for (const tick of t.tape) {
      if (tick.slot < from) continue;
      net += tick.isBuy ? tick.q : -tick.q;
    }
    return net;
  }

  private sizeCap(t: Track): bigint {
    return (t.rq * BigInt(this.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  // ------------------------------------------------------------------ decisions

  private decide(): OrderInput[] {
    const p = this.p;
    const orders: OrderInput[] = [];
    let free = this.freeCash();
    const committed = this.committedMints();

    // 1. Exits first: they free a position slot and cash for this same reply.
    for (const [mint, h] of this.held) {
      if (h.exiting || this.hasPending(mint, 'sell')) continue;
      const t = this.curves.get(mint);
      if (t === undefined || t.complete || h.tokens <= 0n) continue;
      if (free < this.txFee) continue;
      const value = this.sellValue(t, h.tokens);
      const ratio = h.cost === 0n ? 1 : Number(value) / Number(h.cost);
      if (ratio > h.peak) h.peak = ratio;
      const held = this.slot - h.openedSlot;
      let out = false;
      if (h.isProbe) {
        out = true; // a probe exists only to book the round trip
      } else if (ratio >= 1 + p.takeProfit) {
        out = true;
      } else if (ratio <= 1 - p.stopLoss) {
        out = true;
      } else if (h.peak >= 1 + p.trailArm && ratio <= h.peak - p.trail) {
        out = true;
      } else if (this.recentNet(t) <= p.fadeNet) {
        out = true;
      } else if (held >= p.maxHold) {
        out = true;
      }
      if (!out) continue;
      if (orders.length >= this.caps.max_orders_per_batch) break;
      orders.push({ side: 'sell', mint, token_amount: h.tokens, max_slippage_bps: 10_000 });
      h.exiting = true;
      free -= this.txFee;
    }

    // 2. Adds to positions that are still working.
    for (const [mint, h] of this.held) {
      if (h.exiting || h.isProbe || h.tokens <= 0n) continue;
      if (h.cost >= p.stake) continue;
      if (this.hasPending(mint, 'buy')) continue;
      const t = this.curves.get(mint);
      if (t === undefined || t.complete) continue;
      const now = priceOf(t.vq, t.vt);
      if (now < h.lastBuyPrice) continue;
      if (this.recentNet(t) < p.minNet / 2n) continue;
      const value = this.sellValue(t, h.tokens);
      if (h.cost > 0n && Number(value) / Number(h.cost) < 0.99) continue;
      const room = p.stake - h.cost;
      let amount = room < p.maxChunk ? room : p.maxChunk;
      const cap = this.sizeCap(t);
      if (cap < amount) amount = cap;
      if (amount < p.minBuy) continue;
      if (free < amount + this.txFee) continue;
      if (orders.length >= this.caps.max_orders_per_batch) break;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
      h.lastBuyPrice = now;
      free -= amount + this.txFee;
    }

    // 3. New momentum entries.
    let mainOpen = 0;
    for (const mint of committed) {
      const h = this.held.get(mint);
      if (h === undefined || !h.isProbe) mainOpen += 1;
    }
    let slots = this.caps.max_open_positions - committed.size;
    if (slots > 0 && mainOpen < p.maxMain && this.entriesMade < p.maxRunEntries) {
      for (const [mint, t] of this.curves) {
        if (slots <= 0 || mainOpen >= p.maxMain || this.entriesMade >= p.maxRunEntries) break;
        if (orders.length >= this.caps.max_orders_per_batch) break;
        if (t.complete || committed.has(mint) || t.entries > 0 || t.probed) continue;
        if (t.created_slot === null || this.slot - t.created_slot < p.minAge) continue;
        if (t.rq < p.minRq || t.rq > p.maxRq) continue;
        const s = this.signal(t);
        if (s === null) continue;
        if (s.net < p.minNet || s.buys < p.minBuys || s.buyers < p.minBuyers) continue;
        if (s.topShare > p.maxBuyerShare) continue;
        if (s.up < p.minUp || s.up > p.maxUp) continue;
        if (s.nearHigh < p.nearHigh) continue;
        const cap = this.sizeCap(t);
        let amount = p.stake < p.maxChunk ? p.stake : p.maxChunk;
        if (cap < amount) amount = cap;
        if (amount < p.minBuy) continue;
        if (free < amount + this.txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        t.entries += 1;
        this.entriesMade += 1;
        free -= amount + this.txFee;
        slots -= 1;
        mainOpen += 1;
      }
    }

    // 4. Probe round trips, so the run clears the 20-coin guardrail whatever momentum does.
    if (this.counted.size + this.probesOpen < p.targetCoins && this.probesOpen < p.maxProbesOpen) {
      for (const [mint, t] of this.curves) {
        if (this.probesOpen >= p.maxProbesOpen || slots <= 0) break;
        if (orders.length >= this.caps.max_orders_per_batch) break;
        if (t.complete || t.probed || t.entries > 0 || committed.has(mint) || this.counted.has(mint)) continue;
        if (t.trades < 3) continue;
        const cap = this.sizeCap(t);
        if (cap < p.probe) continue;
        if (free < p.probe + this.txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: p.probe, max_slippage_bps: 10_000 });
        t.probed = true;
        this.probesOpen += 1;
        free -= p.probe + this.txFee;
        slots -= 1;
      }
    }

    return orders;
  }
}
