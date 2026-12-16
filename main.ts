// SecondBounceHarvest: a dip-reversion paper-trading bot for the pump.fun
// bonding-curve replay (agent-fun/replay/v2).
//
// Thesis. Most fresh curves are bundled launches that get dumped, and chasing
// breakouts pays the 1.25% curve fee twice for the privilege of being exit
// liquidity. The repeatable pattern in the dev window is narrower: a curve
// that first ran hard enough to hold at least 10 SOL of real reserves, then
// fell 30-60% from its peak price while buyers were still stepping in, tends
// to bounce part of the way back. The creator must not have sold yet; a
// creator exit turns a dip into a rug.
//
// Sizing. The per-reply cap (1% of real reserves) makes a single buy small on
// a 10-20 SOL curve, so the position is built in tranches: a first buy, then
// up to five adds on later batches while the position is no worse than 5%
// underwater, up to 2.4 SOL in total (the cap usually keeps the filled size
// well under that). False starts stay cheap; a bounce that is actually
// happening gets size. At most four main positions run at once, leaving one
// slot for guardrail probes, and new entries stop if equity has fallen far
// enough that the 50% drawdown guardrail could come into play.
//
// Exits follow fixed rules: take profit at +25% of cost (liquidation value, fees
// deducted), stop at -18%, or leave after 450 slots whatever happened. A
// creator sell after entry also ends the trade.
//
// Guardrail probes. The run must round-trip at least 0.01 SOL on at least 20
// coins. Main trades alone may not reach that in six hours, so the bot paces
// tiny probe round trips (0.011 SOL, sold as soon as the buy lands) on liquid,
// recently stable curves until the coin count is safely above the bar.
//
// Deterministic by construction: no clock reads (block time arrives inside
// the batches), no randomness, no I/O. Iteration follows insertion order of
// maps fed by the batch stream, so both graded executions agree byte for byte.

import { runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FEE_RATE = 0.0125; // protocol 95 bps + creator 30 bps

const P = {
  // Entry signal
  minAgeSlots: 50,
  minRealSol: 10,
  maxRealSol: 82,
  dipMin: 0.3, // price at least this far below its all-time peak
  dipMax: 0.6, // ...and no further: deeper is a collapse, not a dip
  windowSlots: 30,
  minWindowNetSol: 0,
  minWindowBuys: 2,
  minWindowBuyers: 3,
  minWindowPriceChange: -0.02,
  // Sizing
  firstBuySol: 0.4,
  addBuySol: 0.4,
  maxAdds: 5,
  addDelaySlots: 2,
  addOnlyAbove: -0.05, // add only while value >= cost * (1 + this)
  maxStakeSol: 2.4,
  minBuySol: 0.01,
  maxMainPositions: 4,
  buySlippageBps: 800,
  // Exits
  takeProfit: 0.25,
  stopLoss: 0.18,
  maxHoldSlots: 450,
  // Risk guard: stop opening main positions below this equity (SOL).
  equityFloorSol: 5.5,
  // Guardrail probes
  probeSol: 0.011,
  probeTargetCoins: 26,
  probeMinRealSol: 25,
  probeWindowSlots: 30,
  probeMaxPriceMove: 0.03,
  assumedWindowSeconds: 21_600, // the final window is six hours
};

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  creator: Pubkey;
  peakPrice: number;
  devSoldSlot: number; // -1 while the creator has not sold
  entered: boolean;
  trades: TapeTrade[];
}

interface Held {
  openedSlot: number;
  investedSol: number; // SOL sent in buys (filled or not), fees included
  adds: number;
  lastBuySlot: number;
  exiting: boolean;
  probe: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const boughtSol = new Map<Pubkey, number>(); // filled buy SOL per mint
const roundTripped = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function coinOf(mint: Pubkey, createdSlot: number | null, creator: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createdSlot, creator, peakPrice: 0, devSoldSlot: -1, entered: false, trades: [] };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** What selling the whole position now would pay, curve and tx fees deducted (SOL). */
function liquidationSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens);
  return (gross * (1 - FEE_RATE) - Number(state.txFeeLamports())) / SOL;
}

function costSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  return pos === undefined ? 0 : Number(pos.cost_lamports) / SOL;
}

interface WindowStats {
  netSol: number;
  buys: number;
  buyers: number;
  priceChange: number;
}

function windowStats(c: Coin, nowSlot: number, windowSlots: number, priceNow: number): WindowStats {
  let net = 0;
  let buys = 0;
  const buyers = new Set<Pubkey>();
  let firstPrice = 0;
  for (const t of c.trades) {
    if (t.slot <= nowSlot - windowSlots) continue;
    if (firstPrice === 0) firstPrice = t.price;
    net += t.buy ? t.sol : -t.sol;
    if (t.buy) {
      buys += 1;
      if (t.user !== c.creator) buyers.add(t.user);
    }
  }
  return {
    netSol: net,
    buys,
    buyers: buyers.size,
    priceChange: firstPrice > 0 ? priceNow / firstPrice - 1 : 0,
  };
}

function pendingBuyMints(state: BotState): Set<Pubkey> {
  const mints = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') mints.add(p.order.mint);
  }
  return mints;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // Fold the batch into the tapes and the round-trip ledger.
    const touched: Pubkey[] = [];
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + Number(f.quote_lamports) / SOL);
      } else if ((boughtSol.get(f.mint) ?? 0) >= 0.01) {
        roundTripped.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coinOf(e.mint, e.slot, e.creator);
        touched.push(e.mint);
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint, null, e.creator);
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        if (price > c.peakPrice) c.peakPrice = price;
        if (!e.is_buy && e.user === c.creator && c.devSoldSlot < 0) c.devSoldSlot = e.slot;
        c.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.quote_amount) / SOL,
          user: e.user,
          price,
        });
        if (c.trades.length > 240) c.trades.splice(0, c.trades.length - 240);
        touched.push(e.mint);
      }
    }

    // Drop bookkeeping for positions the harness closed (completion/flatten).
    const pendingBuys = pendingBuyMints(state);
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
    }

    // ---- Exits -------------------------------------------------------------
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.exiting || !state.positions.has(mint)) continue;
      const pos = state.positions.get(mint)!;
      let exit = h.probe;
      if (!exit) {
        const value = liquidationSol(state, mint);
        const cost = Math.max(costSol(state, mint), 1e-9);
        const c = coins.get(mint);
        exit =
          value >= cost * (1 + P.takeProfit) ||
          value <= cost * (1 - P.stopLoss) ||
          slot - h.openedSlot >= P.maxHoldSlots ||
          (c !== undefined && c.devSoldSlot > h.openedSlot);
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
        h.exiting = true;
      }
    }

    // Free cash and committed slots, counting orders already decided here.
    let freeSol = Number(state.freeCashLamports()) / SOL;
    for (const o of orders) freeSol -= txSol;
    const committed = new Set<Pubkey>([...held.keys(), ...pendingBuys]);
    let mainOpen = 0;
    for (const h of held.values()) if (!h.probe) mainOpen += 1;

    const tryBuy = (mint: Pubkey, wantSol: number): number => {
      // Respect the per-reply cap with a small margin: the harness checks it
      // against reserves shifted by our own earlier flow.
      const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * 0.97;
      const amount = Math.min(wantSol, capSol);
      if (amount < P.minBuySol || orders.length >= maxOrders) return 0;
      if (freeSol < amount + txSol) return 0;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: P.buySlippageBps,
      });
      freeSol -= amount + txSol;
      return amount;
    };

    // ---- Adds: build into a bounce that is not failing ---------------------
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.probe || h.exiting || h.adds >= P.maxAdds) continue;
      if (slot - h.lastBuySlot < P.addDelaySlots) continue;
      if (h.investedSol >= P.maxStakeSol) continue;
      if (!state.positions.has(mint)) continue;
      const value = liquidationSol(state, mint);
      const cost = Math.max(costSol(state, mint), 1e-9);
      if (value < cost * (1 + P.addOnlyAbove)) continue;
      const sent = tryBuy(mint, Math.min(P.addBuySol, P.maxStakeSol - h.investedSol));
      if (sent > 0) {
        h.investedSol += sent;
        h.adds += 1;
        h.lastBuySlot = slot;
      }
    }

    // ---- Entries -----------------------------------------------------------
    let equitySol = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equitySol += liquidationSol(state, mint);
    if (equitySol >= P.equityFloorSol && mainOpen < P.maxMainPositions) {
      const candidates: { mint: Pubkey; netSol: number }[] = [];
      const seen = new Set<Pubkey>();
      for (const mint of touched) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (committed.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.entered || c.createdSlot === null) continue;
        if (slot - c.createdSlot < P.minAgeSlots) continue;
        if (c.devSoldSlot >= 0) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
        const price = priceOf(state, mint);
        if (price <= 0 || c.peakPrice <= 0) continue;
        const dip = 1 - price / c.peakPrice;
        if (dip < P.dipMin || dip > P.dipMax) continue;
        const w = windowStats(c, slot, P.windowSlots, price);
        if (w.netSol < P.minWindowNetSol) continue;
        if (w.buys < P.minWindowBuys || w.buyers < P.minWindowBuyers) continue;
        if (w.priceChange < P.minWindowPriceChange) continue;
        candidates.push({ mint, netSol: w.netSol });
      }
      candidates.sort((a, b) => b.netSol - a.netSol);
      for (const cand of candidates) {
        if (mainOpen >= P.maxMainPositions || orders.length >= maxOrders) break;
        if (committed.size >= state.hello.caps.max_open_positions) break;
        const sent = tryBuy(cand.mint, P.firstBuySol);
        if (sent <= 0) continue;
        const c = coins.get(cand.mint)!;
        c.entered = true;
        held.set(cand.mint, {
          openedSlot: slot,
          investedSol: sent,
          adds: 0,
          lastBuySlot: slot,
          exiting: false,
          probe: false,
        });
        committed.add(cand.mint);
        mainOpen += 1;
      }
    }

    // ---- Guardrail probes --------------------------------------------------
    if (
      firstBlockTime !== null &&
      lastBlockTime !== null &&
      orders.length < maxOrders &&
      committed.size < state.hello.caps.max_open_positions
    ) {
      const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
      const pace = Math.min(1, (elapsed / P.assumedWindowSeconds) * 1.35);
      const wanted = Math.ceil(P.probeTargetCoins * pace);
      const have = roundTripped.size + committed.size;
      if (have < wanted) {
        // Prefer the most liquid recently-stable curve we have not counted.
        let best: Pubkey | null = null;
        let bestReal = 0;
        const seen = new Set<Pubkey>();
        for (const mint of touched) {
          if (seen.has(mint)) continue;
          seen.add(mint);
          if (committed.has(mint) || roundTripped.has(mint)) continue;
          const c = coins.get(mint);
          const curve = state.curves.get(mint);
          if (c === undefined || curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < P.probeMinRealSol || realSol <= bestReal) continue;
          const price = priceOf(state, mint);
          const w = windowStats(c, slot, P.probeWindowSlots, price);
          if (Math.abs(w.priceChange) > P.probeMaxPriceMove) continue;
          if (w.netSol < 0) continue;
          best = mint;
          bestReal = realSol;
        }
        if (best !== null) {
          const sent = tryBuy(best, P.probeSol);
          if (sent > 0) {
            held.set(best, {
              openedSlot: slot,
              investedSol: sent,
              adds: 0,
              lastBuySlot: slot,
              exiting: false,
              probe: true,
            });
            committed.add(best);
          }
        }
      }
    }

    return orders;
  },
});
