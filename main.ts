// Crowd-confirmed momentum for the Pump.fun 6H paper sprint.
// Paradox: the safest launch to buy is one strangers already paid to prove,
// yet every proof makes the next buyer later. So this bot waits for a crowd,
// then refuses to chase once the crowd has already repriced the coin.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Coin {
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  firstPrice: number;
  firstSlot: number;
  entered: boolean;
  exited: boolean;
  entrySlot: number;
  peakValue: number;
  tookProfit: boolean;
}

const coins = new Map<string, Coin>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string, slot: number, price: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      buyers: new Set<string>(),
      buySol: 0,
      sellSol: 0,
      firstPrice: price,
      firstSlot: slot,
      entered: false,
      exited: false,
      entrySlot: 0,
      peakValue: 0,
      tookProfit: false,
    };
    coins.set(mint, coin);
  }
  if (coin.firstPrice === 0 && price > 0) coin.firstPrice = price;
  return coin;
}

await runBot({
  onBatch(state, batch) {
    const orders: Array<Record<string, unknown>> = [];

    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const curve = state.curves.get(event.mint);
      const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
      const coin = coinFor(event.mint, event.slot, price);
      const sol = Number(BigInt(event.sol_amount)) / SOL;
      if (event.is_buy) {
        coin.buyers.add(event.user);
        coin.buySol += sol;
      } else {
        coin.sellSol += sol;
      }
    }

    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

    // Exits first: bank the crowd's gift before it turns into the crowd's exit.
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || pendingMints.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = (Number(holding.token_amount) * price * 0.92) / SOL;
      const cost = Number(holding.cost_lamports) / SOL;
      if (cost <= 0) continue;
      coin.peakValue = Math.max(coin.peakValue, value);
      const multiple = value / cost;
      const heldSlots = batch.slot - coin.entrySlot;
      let sellFraction = 0;
      if (multiple >= 4) sellFraction = 1;
      else if (multiple >= 2.2 && !coin.tookProfit) sellFraction = 0.6;
      else if (coin.peakValue >= cost * 1.6 && value <= coin.peakValue * 0.65) sellFraction = 1;
      else if (multiple <= 0.55) sellFraction = 1;
      else if (heldSlots > 12000 && multiple < 1.25) sellFraction = 1;
      if (sellFraction > 0) {
        const amount = (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 1500 });
          if (sellFraction >= 1) coin.exited = true;
          else coin.tookProfit = true;
        }
      }
    }

    // Entries: demand proof, momentum, and room left on the curve.
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsLeft > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const candidates: Array<{ mint: string; score: number; sizeSol: number }> = [];
      for (const [mint, coin] of coins) {
        if (coin.entered || coin.exited || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (coin.firstPrice <= 0 || price <= 0) continue;
        const runup = price / coin.firstPrice;
        const crowd = coin.buyers.size;
        if (crowd < 16) continue;
        if (coin.buySol < 2.5) continue;
        if (coin.sellSol > coin.buySol * 0.25) continue;
        if (realSol < 1.5 || realSol > 60) continue;
        if (runup < 1.8 || runup > 12) continue;
        if (batch.slot - coin.firstSlot > 20000) continue;
        const score = crowd * Math.min(coin.buySol, 20) * Math.min(runup, 6);
        // Revision after sizing check: a slightly smaller first clip keeps
        // powder dry for a second crowd-confirmed coin in the same hour.
        const sizeSol = Math.min(0.45 + crowd * 0.02, 1.1);
        candidates.push({ mint, score, sizeSol });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const candidate of candidates) {
        if (slotsLeft <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(candidate.mint);
        if (cap === 0n) continue;
        let size = BigInt(Math.round(candidate.sizeSol * SOL));
        const capUse = (cap * 9n) / 10n;
        if (size > capUse) size = capUse;
        if (size < 10_000_000n) continue;
        if (size > state.freeCashLamports() / 2n) continue;
        const coin = coins.get(candidate.mint);
        if (!coin) continue;
        coin.entered = true;
        coin.entrySlot = batch.slot;
        coin.peakValue = 0;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: size,
          max_slippage_bps: 1200,
        });
        slotsLeft -= 1;
      }
    }

    return orders;
  },
});
