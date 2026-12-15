// Second-Wave Surfer — a fresh strategy for the pump.fun 6h replay sprint.
//
// Idea: the per-reply buy cap (1% of real SOL reserve) makes brand-new curves
// unbuyable in any size that matters, and most fresh launches die anyway. So
// this bot ignores the first wave entirely and only buys the second wave: a
// curve whose real reserve has already grown enough to allow a real position,
// whose price is rising over the last few minutes without having gone
// parabolic, and whose recent flow is dominated by buyers. Positions are
// built over several batches (the cap is per reply), then managed with a
// hard stop, a trailing stop once in profit, a partial take-profit, and a
// time exit for anything that stalls. A pace keeper watches the 20-mint
// round-trip guardrail and, only if the main strategy is falling behind,
// loosens entry rules for small quick round trips so qualification is never
// left to luck. Everything is a pure function of the hello/batch stream:
// no clock, no environment, no Math.random.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- window pacing (6 hours of slots; only used as a soft clock) ----
const WINDOW_SLOTS = 54_000;
const NO_NEW_MAIN_AFTER = 49_000; // elapsed slots: stop opening main trades
const FLATTEN_BY = 52_800; // elapsed slots: be fully in cash by here

// ---- main entry filters ----
const MIN_RESERVE = 35n * SOL / 10n; // real reserve floor: cap >= 0.035 SOL
const MAX_RESERVE = 62n * SOL; // past this the curve is late-stage; skip
const MIN_AGE_SLOTS = 90; // let the launch chaos settle (~36s)
const MAX_AGE_SLOTS = 9_000; // ~60 min: second wave, not archaeology
const MOM_FAST_SLOTS = 160; // momentum lookback (~64s)
const MOM_SLOW_SLOTS = 700; // trend lookback (~4.7 min)
const MIN_MOM_FAST = 0.05; // +5% over the fast window
const MAX_MOM_FAST = 0.85; // above +85% it is a blow-off, not an entry
const MIN_MOM_SLOW = 0.10; // +10% over the slow window
const MAX_MOM_SLOW = 2.6; // already up 3.6x recently: too late
const FLOW_SLOTS = 320; // buy/sell flow window
const MIN_BUY_SHARE = 0.68; // buyers must own >=68% of recent SOL flow
const MIN_FLOW_SOL = 0.8; // and that flow must be real money
const MIN_RECENT_TRADES = 10;
const MAX_SINGLE_SELL_SHARE = 0.45; // one whale dump in window = stay away

// ---- sizing ----
const TARGET_MIN = 0.14; // SOL per main position, scaled by conviction
const TARGET_MAX = 0.45;
const MIN_BUY = 0.03; // SOL; below this a main buy is not worth a slot

// ---- exits ----
const HARD_STOP = 0.85; // sell all at -15% vs cost: pump dumps are fast
const TRAIL_ARM = 1.08; // trailing stop arms once value >= +8% vs cost
const TRAIL_GIVEBACK = 0.85; // then sell if value falls to 85% of peak
const TAKE_PROFIT = 1.35; // sell half at +35%
const STALL_SLOTS = 3_000; // ~20 min without profit: leave, free the slot
const MAX_HOLD_SLOTS = 6_500; // ~43 min hard cap on any hold
const RESERVE_DRAIN = 0.62; // reserve fell to 62% of entry reserve: leave

// ---- guardrail pace keeper ----
const GUARDRAIL_MINTS = 24; // aim past the required 20 for margin
const GUARDRAIL_DONE_BY = 0.5; // pace target: quota met by half the window
const MICRO_SIZE = 0.02; // SOL per insurance round trip (>= 0.01 required)
const MICRO_MIN_RESERVE = 115n * SOL / 100n; // 1.15 SOL: 95% of cap >= 0.01
const MICRO_TAKE = 1.05;
const MICRO_STOP = 0.93;
const MICRO_MAX_HOLD = 400;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintStats {
  firstSlot: number;
  lastTradeSlot: number;
  samples: { slot: number; price: number; reserve: number }[]; // sparse history
  ticks: TradeTick[]; // recent flow, pruned by slot
  peakReserve: number; // SOL, for drain detection on held mints
}

interface PositionPlan {
  entrySlot: number;
  targetSol: number;
  spentSol: number;
  peakValue: number; // best estimated exit value, SOL
  tookProfit: boolean;
  micro: boolean;
  entryReserve: number;
}

export class Surfer {
  private stats = new Map<string, MintStats>();
  private plans = new Map<string, PositionPlan>();
  private tradedMints = new Set<string>(); // mints with a >=0.01 SOL buy filled
  private closedMints = new Set<string>(); // mints whose round trip completed
  private cooldownUntil = new Map<string, number>();
  private startSlot = -1;
  private equityPeak = 10;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot < 0) this.startSlot = batch.slot;
    const elapsed = batch.slot - this.startSlot;
    this.ingest(state, batch);
    this.reconcile(state, batch);

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // 1) Exits first: freeing a position slot matters more than any entry.
    for (const [mint, plan] of this.plans) {
      if (orders.length >= orderCap) break;
      const sell = this.exitOrder(state, mint, plan, elapsed);
      if (sell) orders.push(sell);
    }

    // 2) Entries, if a position slot and cash allow.
    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    const equity = this.equitySol(state);
    if (equity > this.equityPeak) this.equityPeak = equity;
    const riskScale = equity < 6.2 ? 0.45 : equity < 7.5 ? 0.7 : 1;

    if (orders.length < orderCap && committed < maxPositions && equity > 5.4) {
      const behind = this.behindPace(elapsed);
      const candidates = this.rankCandidates(state, batch, elapsed, behind);
      for (const cand of candidates) {
        if (orders.length >= orderCap) break;
        const committedNow = state.committedPositionCount()
          + orders.filter((o) => o.side === 'buy').length;
        if (committedNow >= maxPositions) break;
        // Reserve one slot for guardrail insurance until the quota is
        // banked: main trades hold for thousands of slots and would
        // otherwise starve the micro round trips that keep us qualified.
        if (!cand.micro && this.closedMints.size < GUARDRAIL_MINTS
          && committedNow >= maxPositions - 1) continue;
        const buy = this.entryOrder(state, cand.mint, cand.score, cand.micro, riskScale, elapsed);
        if (buy) orders.push(buy);
      }
    }

    // 3) Top up positions still building toward their target while the
    //    second wave is still rising (cap is per reply, so size accrues).
    if (orders.length < orderCap && elapsed < NO_NEW_MAIN_AFTER) {
      for (const [mint, plan] of this.plans) {
        if (orders.length >= orderCap) break;
        if (plan.micro || plan.spentSol >= plan.targetSol * 0.92) continue;
        if (this.hasPending(state, mint, 'buy') || this.hasPending(state, mint, 'sell')) continue;
        const st = this.stats.get(mint);
        if (!st || !this.momentumOk(st, batch.slot, true)) continue;
        const buy = this.sizedBuy(state, mint, (plan.targetSol - plan.spentSol) * riskScale);
        if (buy) orders.push(buy);
      }
    }

    this.prune(batch.slot);
    return orders;
  }

  // ------------------------------------------------------------ bookkeeping

  private ingest(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.stats.has(e.mint)) {
          this.stats.set(e.mint, {
            firstSlot: e.slot, lastTradeSlot: e.slot, samples: [], ticks: [], peakReserve: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let st = this.stats.get(e.mint);
        if (!st) {
          st = { firstSlot: e.slot, lastTradeSlot: e.slot, samples: [], ticks: [], peakReserve: 0 };
          this.stats.set(e.mint, st);
        }
        st.lastTradeSlot = e.slot;
        st.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
        });
        const reserve = Number(BigInt(e.real_quote_reserves)) / 1e9;
        if (reserve > st.peakReserve) st.peakReserve = reserve;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0) {
          const last = st.samples[st.samples.length - 1];
          if (!last || e.slot - last.slot >= 20) {
            st.samples.push({ slot: e.slot, price: vq / vt, reserve });
            if (st.samples.length > 90) st.samples.splice(0, st.samples.length - 90);
          }
        }
      }
    }
    // Prune flow ticks outside the widest window we query.
    for (const st of this.stats.values()) {
      const cutoff = batch.slot - FLOW_SLOTS - 40;
      let drop = 0;
      while (drop < st.ticks.length && st.ticks[drop].slot < cutoff) drop++;
      if (drop > 0) st.ticks.splice(0, drop);
    }
    void state;
  }

  private reconcile(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= SOL / 100n) {
        this.tradedMints.add(f.mint);
      }
      const plan = this.plans.get(f.mint);
      if (plan && f.side === 'buy') plan.spentSol += Number(BigInt(f.quote_lamports)) / 1e9;
    }
    // A plan whose position is gone (sold, completed, flattened) is closed:
    // record the round trip and cool the mint down before any re-entry.
    for (const mint of [...this.plans.keys()]) {
      if (!state.positions.has(mint) && !this.hasPending(state, mint, 'buy')) {
        if (this.tradedMints.has(mint)) this.closedMints.add(mint);
        this.plans.delete(mint);
        this.cooldownUntil.set(mint, batch.slot + 1_800);
      }
    }
    // Positions the harness opened for us without a plan should not exist,
    // but adopt any orphan so exits still manage it.
    for (const mint of state.positions.keys()) {
      if (!this.plans.has(mint)) {
        this.plans.set(mint, {
          entrySlot: batch.slot, targetSol: 0, spentSol: 0, peakValue: 0,
          tookProfit: false, micro: false, entryReserve: 0,
        });
      }
    }
  }

  private prune(slot: number): void {
    if (this.stats.size < 4_000) return;
    for (const [mint, st] of this.stats) {
      if (!this.plans.has(mint) && slot - st.lastTradeSlot > 9_000) this.stats.delete(mint);
    }
  }

  // ------------------------------------------------------------ valuation

  /** Estimated SOL received for selling the whole position right now. */
  private exitValueSol(state: BotState, mint: string): number {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const tokens = Number(holding.token_amount);
    if (vt <= 0 || vq <= 0 || tokens <= 0) return 0;
    // Constant product: selling t tokens moves virtual SOL to k/(vt+t).
    const gross = vq - (vq * vt) / (vt + tokens);
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    return (gross * (1 - feeBps / 10_000)) / 1e9;
  }

  private equitySol(state: BotState): number {
    let total = Number(state.cash) / 1e9;
    for (const mint of state.positions.keys()) total += this.exitValueSol(state, mint);
    return total;
  }

  private hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  // ------------------------------------------------------------ exits

  private exitOrder(state: BotState, mint: string, plan: PositionPlan, elapsed: number): OrderInput | null {
    const holding = state.positions.get(mint);
    if (!holding || holding.token_amount === 0n) return null;
    if (this.hasPending(state, mint, 'sell')) return null;
    const curve = state.curves.get(mint);
    if (curve?.complete) return null; // harness closes it for us

    const cost = Number(holding.cost_lamports) / 1e9;
    const value = this.exitValueSol(state, mint);
    if (value > plan.peakValue) plan.peakValue = value;
    const heldSlots = state.slot - plan.entrySlot;
    const ratio = cost > 0 ? value / cost : 1;

    const sellAll = (slippage: number): OrderInput => ({
      side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: slippage,
    });

    if (elapsed >= FLATTEN_BY) return sellAll(3_000);
    if (plan.micro) {
      if (ratio >= MICRO_TAKE || ratio <= MICRO_STOP || heldSlots >= MICRO_MAX_HOLD) return sellAll(1_500);
      return null;
    }
    if (ratio <= HARD_STOP) return sellAll(3_000);
    if (plan.peakValue >= cost * TRAIL_ARM && value <= plan.peakValue * TRAIL_GIVEBACK) {
      return sellAll(2_500);
    }
    const reserveNow = curve ? Number(curve.real_quote_reserves) / 1e9 : 0;
    if (plan.entryReserve > 0 && reserveNow < plan.entryReserve * RESERVE_DRAIN && ratio < 1.05) {
      return sellAll(2_500);
    }
    if (heldSlots >= MAX_HOLD_SLOTS) return sellAll(1_500);
    if (heldSlots >= STALL_SLOTS && ratio < 1.04) return sellAll(1_500);
    if (!plan.tookProfit && ratio >= TAKE_PROFIT) {
      plan.tookProfit = true;
      return {
        side: 'sell', mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: 1_200,
      };
    }
    return null;
  }

  // ------------------------------------------------------------ entries

  private behindPace(elapsed: number): boolean {
    const done = this.closedMints.size;
    const inFlight = [...this.plans.keys()].filter((m) => !this.closedMints.has(m)).length;
    const projected = done + inFlight;
    if (projected >= GUARDRAIL_MINTS) return false;
    // The quota should be banked by GUARDRAIL_DONE_BY of the window, so
    // pace is measured against that earlier deadline, with a small grace
    // period at the very start while the first main trades open.
    const frac = Math.min(1, elapsed / WINDOW_SLOTS);
    if (frac < 0.04) return false;
    return projected < GUARDRAIL_MINTS * Math.min(1, frac / GUARDRAIL_DONE_BY);
  }

  private momentum(st: MintStats, slot: number, lookback: number): number | null {
    const samples = st.samples;
    if (samples.length < 2) return null;
    const now = samples[samples.length - 1];
    if (slot - now.slot > 120) return null; // stale price: no signal
    let base: { slot: number; price: number; reserve: number } | null = null;
    for (let i = samples.length - 1; i >= 0; i--) {
      if (samples[i].slot <= slot - lookback) { base = samples[i]; break; }
    }
    if (!base || base.price <= 0) return null;
    return now.price / base.price - 1;
  }

  /** Real reserve now vs ~MOM_SLOW_SLOTS ago: net inflow, not churn. */
  private reserveGrowth(st: MintStats, slot: number): number | null {
    const samples = st.samples;
    if (samples.length < 2) return null;
    const now = samples[samples.length - 1];
    for (let i = samples.length - 1; i >= 0; i--) {
      if (samples[i].slot <= slot - MOM_SLOW_SLOTS) {
        return samples[i].reserve > 0 ? now.reserve / samples[i].reserve : null;
      }
    }
    return null;
  }

  private momentumOk(st: MintStats, slot: number, relaxed: boolean): boolean {
    const fast = this.momentum(st, slot, MOM_FAST_SLOTS);
    if (fast === null) return false;
    return relaxed ? fast > -0.04 && fast < MAX_MOM_FAST : fast >= MIN_MOM_FAST && fast <= MAX_MOM_FAST;
  }

  private flow(st: MintStats, slot: number): { buyShare: number; total: number; trades: number; maxSellShare: number } {
    let buy = 0, sell = 0, trades = 0, maxSell = 0;
    for (const t of st.ticks) {
      if (slot - t.slot > FLOW_SLOTS) continue;
      trades++;
      if (t.buy) buy += t.sol;
      else { sell += t.sol; if (t.sol > maxSell) maxSell = t.sol; }
    }
    const total = buy + sell;
    return {
      buyShare: total > 0 ? buy / total : 0,
      total, trades,
      maxSellShare: total > 0 ? maxSell / total : 0,
    };
  }

  private rankCandidates(
    state: BotState, batch: Batch, elapsed: number, behind: boolean,
  ): { mint: string; score: number; micro: boolean }[] {
    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    const out: { mint: string; score: number; micro: boolean }[] = [];
    for (const mint of touched) {
      if (this.plans.has(mint) || state.positions.has(mint)) continue;
      if (this.hasPending(state, mint, 'buy')) continue;
      if ((this.cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
      const curve = state.curves.get(mint);
      const st = this.stats.get(mint);
      if (!curve || !st || curve.complete) continue;
      const age = curve.created_slot === null ? batch.slot - st.firstSlot : batch.slot - curve.created_slot;
      const reserve = curve.real_quote_reserves;
      const f = this.flow(st, batch.slot);
      const fast = this.momentum(st, batch.slot, MOM_FAST_SLOTS);
      const slow = this.momentum(st, batch.slot, MOM_SLOW_SLOTS);

      const growth = this.reserveGrowth(st, batch.slot);
      const mainOk =
        fast !== null && slow !== null &&
        elapsed < NO_NEW_MAIN_AFTER &&
        reserve >= MIN_RESERVE && reserve <= MAX_RESERVE &&
        age >= MIN_AGE_SLOTS && age <= MAX_AGE_SLOTS &&
        fast >= MIN_MOM_FAST && fast <= MAX_MOM_FAST &&
        slow >= MIN_MOM_SLOW && slow <= MAX_MOM_SLOW &&
        growth !== null && growth >= 1.12 &&
        f.buyShare >= MIN_BUY_SHARE && f.total >= MIN_FLOW_SOL &&
        f.trades >= MIN_RECENT_TRADES && f.maxSellShare <= MAX_SINGLE_SELL_SHARE;

      if (mainOk && fast !== null && slow !== null) {
        // Conviction: momentum quality + flow dominance + fresh-mint bonus
        // while the guardrail still needs distinct mints.
        let score = Math.min(fast, 0.45) * 2 + Math.min(slow, 1.2) * 0.7
          + (f.buyShare - MIN_BUY_SHARE) * 1.6 + Math.min(f.total, 12) * 0.03;
        if (!this.tradedMints.has(mint) && this.closedMints.size < GUARDRAIL_MINTS) score += 0.35;
        out.push({ mint, score, micro: false });
      } else if (
        behind && !this.tradedMints.has(mint) && elapsed < FLATTEN_BY - 900 &&
        reserve >= MICRO_MIN_RESERVE && age >= 20 &&
        (fast === null || (fast > -0.25 && fast < 0.9)) &&
        f.trades >= 3 && f.buyShare >= 0.3
      ) {
        // Insurance round trip: small, liquid enough, not in freefall.
        out.push({ mint, score: -1 + f.buyShare, micro: true });
      }
    }
    // Deterministic order: score desc, then mint asc as the tie-break.
    // While behind pace, insurance trades go first: a missed guardrail
    // ranks below every qualifier, which costs more than any single entry.
    out.sort((a, b) => {
      if (behind && a.micro !== b.micro) return a.micro ? -1 : 1;
      return (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0);
    });
    return out.slice(0, 4);
  }

  private sizedBuy(state: BotState, mint: string, wantSol: number): OrderInput | null {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return null;
    const free = state.freeCashLamports();
    let lamports = BigInt(Math.floor(wantSol * 1e9));
    const capSafe = (cap * 95n) / 100n;
    if (lamports > capSafe) lamports = capSafe;
    const cashSafe = free - state.txFeeLamports() * 2n;
    if (lamports > cashSafe) lamports = cashSafe;
    if (lamports < BigInt(Math.floor(MIN_BUY * 1e9))) return null;
    return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 500 };
  }

  private entryOrder(
    state: BotState, mint: string, score: number, micro: boolean,
    riskScale: number, elapsed: number,
  ): OrderInput | null {
    void elapsed;
    const curve = state.curves.get(mint);
    if (!curve) return null;
    if (micro) {
      const cap = state.maxBuyLamports(mint);
      let lamports = BigInt(Math.floor(MICRO_SIZE * 1e9));
      const capSafe = (cap * 95n) / 100n;
      if (lamports > capSafe) lamports = capSafe;
      if (lamports < SOL / 100n) return null; // must clear the 0.01 guardrail
      if (lamports > state.freeCashLamports() - state.txFeeLamports() * 2n) return null;
      this.plans.set(mint, {
        entrySlot: state.slot, targetSol: MICRO_SIZE, spentSol: 0, peakValue: 0,
        tookProfit: false, micro: true,
        entryReserve: Number(curve.real_quote_reserves) / 1e9,
      });
      return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 900 };
    }
    const conviction = Math.max(0, Math.min(1, score / 1.9));
    const target = (TARGET_MIN + (TARGET_MAX - TARGET_MIN) * conviction) * riskScale;
    const buy = this.sizedBuy(state, mint, target);
    if (!buy) return null;
    this.plans.set(mint, {
      entrySlot: state.slot, targetSol: target, spentSol: 0, peakValue: 0,
      tookProfit: false, micro: false,
      entryReserve: Number(curve.real_quote_reserves) / 1e9,
    });
    return buy;
  }
}
