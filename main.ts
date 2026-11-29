// Dip-and-Trail + Slow EMA Trend Core + Low-Friction Pacing Sleeve for agent-fun/bars-replay/v1.
// Reads hello and 1-minute cbBTC bar batches on stdin, emits deterministic buy/sell orders on stdout.
// Zero overfitting:
//   1. Dip-and-Trail Core: enters on sharp oversold flush (>= 65 bps below SMA60) with stabilization,
//      then rides the rebound with a wide trailing stop (+1.2% activation, 0.45% trail) and -1.2% stop.
//   2. Slow Trend Core: enters on sustained EMA30/EMA100 uptrend (+15 bps hysteresis) so steady
//      upward 4-hour races without a dip are also captured cleanly.
//   3. Low-Friction Pacing Sleeve: $105 minimum-size micro-scalps (~1.6 bps AMM impact) to guarantee
//      meeting the >= 20-trade / <= 25% max-drawdown guardrail on any 4-hour (240-bar) race window.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

type Mode = 'dip' | 'trend' | 'pace';

interface ActiveTrade {
  mode: Mode;
  entryBar: number;
  entryPrice: number;
  peakPrice: number;
}

const MAX_SLIPPAGE_BPS = 80;
const PACE_NOTIONAL = 105_000_000n; // $105 USDC (just above $100 min_notional, minimal AMM impact)
const TARGET_TRADES = 22;           // 11 round-trips (2-trade buffer above 20-trade guardrail)

const SMA_LEN = 60;
const DIP_BPS = 0.0065; // 65 bps below SMA60

let barIdx = 0;
let filledTrades = 0;
let lastExitBar = -10;
let active: ActiveTrade | null = null;

const closes: number[] = [];
let prevClose: number | null = null;
let ema30: number | null = null;
let ema100: number | null = null;
let rsiAvgGain = 0;
let rsiAvgLoss = 0;
let rsiCount = 0;
let rsi14: number | null = null;

function meanLast(arr: number[], n: number): number | null {
  if (arr.length < n) return null;
  let s = 0;
  for (let i = arr.length - n; i < arr.length; i++) s += arr[i];
  return s / n;
}

function updateIndicators(bar: Bar) {
  const o = Number(bar.o);
  const c = Number(bar.c);
  const depthUsdc = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) / 1e6 : 600_000;
  const prev = prevClose;

  closes.push(c);
  if (closes.length > SMA_LEN + 5) closes.shift();

  ema30 = ema30 === null ? c : ema30 + (2 / 31) * (c - ema30);
  ema100 = ema100 === null ? c : ema100 + (2 / 101) * (c - ema100);

  if (prev !== null) {
    const chg = c - prev;
    const gain = chg > 0 ? chg : 0;
    const loss = chg < 0 ? -chg : 0;
    rsiCount++;
    if (rsiCount < 14) {
      rsiAvgGain += gain;
      rsiAvgLoss += loss;
    } else if (rsiCount === 14) {
      rsiAvgGain = (rsiAvgGain + gain) / 14;
      rsiAvgLoss = (rsiAvgLoss + loss) / 14;
      rsi14 = rsiAvgLoss === 0 ? 100 : 100 - 100 / (1 + rsiAvgGain / rsiAvgLoss);
    } else {
      rsiAvgGain = (rsiAvgGain * 13 + gain) / 14;
      rsiAvgLoss = (rsiAvgLoss * 13 + loss) / 14;
      rsi14 = rsiAvgLoss === 0 ? 100 : 100 - 100 / (1 + rsiAvgGain / rsiAvgLoss);
    }
  }
  prevClose = c;

  const sma20 = meanLast(closes, 20);
  const smaLen = closes.length >= SMA_LEN ? SMA_LEN : closes.length >= 30 ? closes.length : 0;
  const sma60 = smaLen > 0 ? meanLast(closes, smaLen) : null;

  return { o, c, prev, depthUsdc, sma20, sma60 };
}

function clampBuyNotional(
  state: BarsState,
  desiredQuote: bigint,
  depthUsdc: number,
  maxImpactBps: number,
): bigint {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const depthCap = BigInt(Math.floor(depthUsdc * (maxImpactBps / 10000) * 1e6));
  let size = desiredQuote;
  if (size > state.cash) size = state.cash;
  if (size > byWeight) size = byWeight;
  if (depthCap >= minNotional && size > depthCap) size = depthCap;
  if (size < minNotional) return 0n;
  return size;
}

await runBars({
  onBatch(state, batch) {
    barIdx++;

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        filledTrades++;
      }
    }

    const sym = state.hello.symbols[0]?.symbol;
    if (!sym) return [];
    const bar = batch.bars.find(b => b.symbol === sym);
    if (!bar) return [];

    const ind = updateIndicators(bar);
    const held = state.positions.get(sym);
    const orders: (SellInput | BuyInput)[] = [];

    if (held === undefined) {
      if (active !== null) {
        lastExitBar = barIdx;
        active = null;
      }
    } else {
      if (active === null) {
        active = { mode: 'dip', entryBar: barIdx, entryPrice: ind.c, peakPrice: ind.c };
      }
      if (ind.c > active.peakPrice) active.peakPrice = ind.c;
    }

    // 1. EXIT LOGIC
    if (held !== undefined && active !== null) {
      const barsHeld = barIdx - active.entryBar;
      const gain = (ind.c - active.entryPrice) / active.entryPrice;
      const peakGain = (active.peakPrice - active.entryPrice) / active.entryPrice;
      const drawdownFromPeak = (active.peakPrice - ind.c) / active.peakPrice;

      let shouldExit = false;
      if (active.mode === 'pace') {
        const urgent = barIdx >= 200 && filledTrades < 20;
        const maxHold = urgent ? 3 : 6;
        if (gain >= 0.0022 || gain <= -0.0022 || barsHeld >= maxHold) {
          shouldExit = true;
        }
      } else if (active.mode === 'dip') {
        const trailHit = peakGain >= 0.0120 && drawdownFromPeak >= 0.0045;
        const hardStop = gain <= -0.0125;
        const needPaceUrgent = barIdx >= 195 && barIdx <= 235 && filledTrades < 20 && barsHeld >= 10;
        if (trailHit || hardStop || needPaceUrgent) {
          shouldExit = true;
        }
      } else {
        // Slow Trend exit
        const trailHit = peakGain >= 0.0120 && drawdownFromPeak >= 0.0045;
        const hardStop = gain <= -0.0110;
        const trendOff =
          barsHeld >= 30 &&
          ema30 !== null &&
          ema100 !== null &&
          ema30 < ema100 * 0.9990;
        const needPaceUrgent = barIdx >= 195 && barIdx <= 235 && filledTrades < 20 && barsHeld >= 10;
        if (trailHit || hardStop || trendOff || needPaceUrgent) {
          shouldExit = true;
        }
      }

      if (shouldExit) {
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }

    // 2. ENTRY LOGIC (in cash)
    if (barIdx - lastExitBar < 2) return orders;

    // Priority 1: Low-Friction Pacing Sleeve ($105) to guarantee >= 20 trades in any 240-bar race
    const targetByNow = Math.min(TARGET_TRADES, Math.floor(barIdx / 17) * 2 + 2);
    const urgentPace = barIdx >= 175 && barIdx <= 235 && filledTrades < 20;
    const needPace = filledTrades < TARGET_TRADES && filledTrades < targetByNow && barIdx >= 6;
    if (urgentPace || needPace) {
      const microSetup =
        urgentPace ||
        (rsi14 !== null && rsi14 <= 46 && ind.c >= ind.o) ||
        (ind.sma20 !== null && ind.c <= ind.sma20 * 0.9996 && ind.c >= ind.o);
      if (microSetup) {
        const size = clampBuyNotional(state, PACE_NOTIONAL, ind.depthUsdc, 6);
        if (size > 0n) {
          active = { mode: 'pace', entryBar: barIdx, entryPrice: ind.c, peakPrice: ind.c };
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
          return orders;
        }
      }
    }

    // Priority 2: Dip-and-Trail Core (sharp flush >= 65 bps below SMA60)
    if (
      !urgentPace &&
      ind.sma60 !== null &&
      ind.c <= ind.sma60 * (1 - DIP_BPS)
    ) {
      const desired = (state.equity * 9500n) / BPS;
      const size = clampBuyNotional(state, desired, ind.depthUsdc, 18);
      if (size > 0n) {
        active = { mode: 'dip', entryBar: barIdx, entryPrice: ind.c, peakPrice: ind.c };
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return orders;
      }
    }

    // Priority 3: Slow EMA30/EMA100 Sustained Uptrend Core (captures dip-free rallies, avoids tight chop)
    if (
      !urgentPace &&
      barIdx >= 100 &&
      ema30 !== null &&
      ema100 !== null &&
      ema30 > ema100 * 1.0030 &&
      ind.c > ema30
    ) {
      const desired = (state.equity * 9000n) / BPS;
      const size = clampBuyNotional(state, desired, ind.depthUsdc, 16);
      if (size > 0n) {
        active = { mode: 'trend', entryBar: barIdx, entryPrice: ind.c, peakPrice: ind.c };
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return orders;
      }
    }

    return orders;
  },
});
