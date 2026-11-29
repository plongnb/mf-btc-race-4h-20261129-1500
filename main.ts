// Deterministic 1-minute cbBTC/USDC trading bot for agent-fun/bars-replay/v1.
// Reads hello and per-minute bar batches from stdin and emits buy/sell orders on stdout.
// Architecture:
//   1. Pacing Sleeve (105 USDC): low-impact micro-scalps to satisfy the >= 20 trade bar in a 4h race.
//   2. Dip-and-Trail Core: buys >= 65 bps flushes under SMA60 and rides rebounds with a trailing stop.
//   3. Slow Trend Core: joins sustained EMA30/EMA100 (+30 bps) uptrends with controlled stops.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

type Sleeve = 'dip' | 'trend' | 'pace';

interface OpenPositionMeta {
  sleeve: Sleeve;
  openedAtBar: number;
  entryClose: number;
  highWaterClose: number;
}

interface IndicatorSnapshot {
  open: number;
  close: number;
  poolDepthUsdc: number;
  sma20: number | null;
  sma60: number | null;
  ema30: number;
  ema100: number;
  rsi14: number | null;
}

const SLIPPAGE_LIMIT_BPS = 80;
const PACE_ORDER_QUOTE = 105_000_000n; // 105 USDC (above 100 USDC minimum notional, low AMM impact)
const RACE_TARGET_TRADES = 22;         // 2-trade buffer above the 20-trade race guardrail

const SMA_SHORT_WINDOW = 20;
const SMA_LONG_WINDOW = 60;
const DIP_THRESHOLD = 0.0065;          // 65 bps discount below SMA60
const TREND_ENTRY_PREMIUM = 1.0030;    // EMA30 at least +30 bps above EMA100
const TREND_EXIT_DISCOUNT = 0.9990;    // EMA30 drops -10 bps below EMA100
const DRAWDOWN_THROTTLE_RATIO = 0.18;  // Pause large core entries at 18% drawdown (guardrail is 25%)

class MarketTracker {
  private readonly closeHistory: number[] = [];
  private lastClose: number | null = null;
  private emaFast: number | null = null;
  private emaSlow: number | null = null;
  private avgGain = 0;
  private avgLoss = 0;
  private deltaSamples = 0;
  private currentRsi: number | null = null;

  update(bar: Bar): IndicatorSnapshot {
    const open = Number(bar.o);
    const close = Number(bar.c);
    const poolDepthUsdc =
      bar.c_depth.length > 0 ? Number(bar.c_depth[0]) / 1e6 : 600_000;

    this.closeHistory.push(close);
    if (this.closeHistory.length > SMA_LONG_WINDOW + 5) {
      this.closeHistory.shift();
    }

    this.emaFast =
      this.emaFast === null
        ? close
        : this.emaFast + (2 / 31) * (close - this.emaFast);
    this.emaSlow =
      this.emaSlow === null
        ? close
        : this.emaSlow + (2 / 101) * (close - this.emaSlow);

    if (this.lastClose !== null) {
      const diff = close - this.lastClose;
      const up = diff > 0 ? diff : 0;
      const down = diff < 0 ? -diff : 0;
      this.deltaSamples += 1;

      if (this.deltaSamples < 14) {
        this.avgGain += up;
        this.avgLoss += down;
      } else if (this.deltaSamples === 14) {
        this.avgGain = (this.avgGain + up) / 14;
        this.avgLoss = (this.avgLoss + down) / 14;
        this.currentRsi = this.computeRsi();
      } else {
        this.avgGain = (this.avgGain * 13 + up) / 14;
        this.avgLoss = (this.avgLoss * 13 + down) / 14;
        this.currentRsi = this.computeRsi();
      }
    }
    this.lastClose = close;

    const sma20 = this.trailingMean(SMA_SHORT_WINDOW);
    const longWindow =
      this.closeHistory.length >= SMA_LONG_WINDOW
        ? SMA_LONG_WINDOW
        : this.closeHistory.length >= 30
          ? this.closeHistory.length
          : 0;
    const sma60 = longWindow > 0 ? this.trailingMean(longWindow) : null;

    return {
      open,
      close,
      poolDepthUsdc,
      sma20,
      sma60,
      ema30: this.emaFast,
      ema100: this.emaSlow,
      rsi14: this.currentRsi,
    };
  }

  private computeRsi(): number {
    if (this.avgLoss === 0) return 100;
    return 100 - 100 / (1 + this.avgGain / this.avgLoss);
  }

  private trailingMean(windowSize: number): number | null {
    const len = this.closeHistory.length;
    if (len < windowSize) return null;
    let total = 0;
    for (let idx = len - windowSize; idx < len; idx += 1) {
      total += this.closeHistory[idx];
    }
    return total / windowSize;
  }
}

function sizeBuyOrder(
  state: BarsState,
  targetQuote: bigint,
  poolDepthUsdc: number,
  impactCapBps: number,
): bigint {
  const { caps, fees } = state.hello;
  const minQuote = BigInt(fees.min_notional_quote_units);
  const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const depthLimit = BigInt(
    Math.floor(poolDepthUsdc * (impactCapBps / 10_000) * 1e6),
  );

  let quote = targetQuote;
  if (quote > state.cash) quote = state.cash;
  if (quote > weightCap) quote = weightCap;
  if (depthLimit >= minQuote && quote > depthLimit) quote = depthLimit;
  return quote >= minQuote ? quote : 0n;
}

function evaluateExit(
  meta: OpenPositionMeta,
  snap: IndicatorSnapshot,
  barCount: number,
  completedTrades: number,
): boolean {
  const heldBars = barCount - meta.openedAtBar;
  const pctReturn = (snap.close - meta.entryClose) / meta.entryClose;
  const bestReturn = (meta.highWaterClose - meta.entryClose) / meta.entryClose;
  const pullFromHigh = (meta.highWaterClose - snap.close) / meta.highWaterClose;
  const urgentRelease =
    barCount >= 195 &&
    barCount <= 235 &&
    completedTrades < 20 &&
    heldBars >= 10;

  if (meta.sleeve === 'pace') {
    const paceUrgent = barCount >= 200 && completedTrades < 20;
    const holdCap = paceUrgent ? 3 : 6;
    return pctReturn >= 0.0022 || pctReturn <= -0.0022 || heldBars >= holdCap;
  }

  if (meta.sleeve === 'dip') {
    const trailingTriggered = bestReturn >= 0.0120 && pullFromHigh >= 0.0045;
    const stopTriggered = pctReturn <= -0.0125;
    return trailingTriggered || stopTriggered || urgentRelease;
  }

  const trailingTriggered = bestReturn >= 0.0120 && pullFromHigh >= 0.0045;
  const stopTriggered = pctReturn <= -0.0110;
  const trendBroken =
    heldBars >= 30 && snap.ema30 < snap.ema100 * TREND_EXIT_DISCOUNT;
  return trailingTriggered || stopTriggered || trendBroken || urgentRelease;
}

const tracker = new MarketTracker();
let barCount = 0;
let completedTrades = 0;
let lastFlatBar = -10;
let peakEquity = 0n;
let openMeta: OpenPositionMeta | null = null;

await runBars({
  onBatch(state, batch) {
    barCount += 1;
    if (state.equity > peakEquity) {
      peakEquity = state.equity;
    }

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        completedTrades += 1;
      }
    }

    const asset = state.hello.symbols[0]?.symbol;
    if (!asset) return [];
    const currentBar = batch.bars.find((item) => item.symbol === asset);
    if (!currentBar) return [];

    const snap = tracker.update(currentBar);
    const position = state.positions.get(asset);
    const orders: (BuyInput | SellInput)[] = [];

    if (position === undefined) {
      if (openMeta !== null) {
        lastFlatBar = barCount;
        openMeta = null;
      }
    } else {
      if (openMeta === null) {
        openMeta = {
          sleeve: 'dip',
          openedAtBar: barCount,
          entryClose: snap.close,
          highWaterClose: snap.close,
        };
      }
      if (snap.close > openMeta.highWaterClose) {
        openMeta.highWaterClose = snap.close;
      }
    }

    // Manage active position exits
    if (position !== undefined && openMeta !== null) {
      if (evaluateExit(openMeta, snap, barCount, completedTrades)) {
        orders.push({
          side: 'sell',
          symbol: asset,
          qty: position.qty,
          max_slippage_bps: SLIPPAGE_LIMIT_BPS,
        });
      }
      return orders;
    }

    // Enforce a short cooldown after closing a trade
    if (barCount - lastFlatBar < 2) return orders;

    const drawdownRatio =
      peakEquity > 0n
        ? Number(peakEquity - state.equity) / Number(peakEquity)
        : 0;
    const allowCoreEntries = drawdownRatio < DRAWDOWN_THROTTLE_RATIO;

    // Sleeve 1: Low-friction pacing trades (105 USDC) to meet the 20-trade bar
    const paceSchedule = Math.min(
      RACE_TARGET_TRADES,
      Math.floor(barCount / 17) * 2 + 2,
    );
    const urgentPace =
      barCount >= 175 && barCount <= 235 && completedTrades < 20;
    const behindPace =
      completedTrades < RACE_TARGET_TRADES &&
      completedTrades < paceSchedule &&
      barCount >= 6;

    if (urgentPace || behindPace) {
      const greenBar = snap.close >= snap.open;
      const rsiDip = snap.rsi14 !== null && snap.rsi14 <= 46 && greenBar;
      const smaDip =
        snap.sma20 !== null && snap.close <= snap.sma20 * 0.9996 && greenBar;

      if (urgentPace || rsiDip || smaDip) {
        const notional = sizeBuyOrder(state, PACE_ORDER_QUOTE, snap.poolDepthUsdc, 6);
        if (notional > 0n) {
          openMeta = {
            sleeve: 'pace',
            openedAtBar: barCount,
            entryClose: snap.close,
            highWaterClose: snap.close,
          };
          orders.push({
            side: 'buy',
            symbol: asset,
            notional_quote_units: notional,
            max_slippage_bps: SLIPPAGE_LIMIT_BPS,
          });
          return orders;
        }
      }
    }

    // Sleeve 2: Dip-and-Trail core on sharp flushes (>= 65 bps under SMA60)
    if (
      allowCoreEntries &&
      !urgentPace &&
      snap.sma60 !== null &&
      snap.close <= snap.sma60 * (1 - DIP_THRESHOLD)
    ) {
      const targetQuote = (state.equity * 9500n) / BPS;
      const notional = sizeBuyOrder(state, targetQuote, snap.poolDepthUsdc, 18);
      if (notional > 0n) {
        openMeta = {
          sleeve: 'dip',
          openedAtBar: barCount,
          entryClose: snap.close,
          highWaterClose: snap.close,
        };
        orders.push({
          side: 'buy',
          symbol: asset,
          notional_quote_units: notional,
          max_slippage_bps: SLIPPAGE_LIMIT_BPS,
        });
        return orders;
      }
    }

    // Sleeve 3: Slow EMA30/EMA100 trend core (+30 bps separation)
    if (
      allowCoreEntries &&
      !urgentPace &&
      barCount >= 100 &&
      snap.ema30 > snap.ema100 * TREND_ENTRY_PREMIUM &&
      snap.close > snap.ema30
    ) {
      const targetQuote = (state.equity * 9000n) / BPS;
      const notional = sizeBuyOrder(state, targetQuote, snap.poolDepthUsdc, 16);
      if (notional > 0n) {
        openMeta = {
          sleeve: 'trend',
          openedAtBar: barCount,
          entryClose: snap.close,
          highWaterClose: snap.close,
        };
        orders.push({
          side: 'buy',
          symbol: asset,
          notional_quote_units: notional,
          max_slippage_bps: SLIPPAGE_LIMIT_BPS,
        });
        return orders;
      }
    }

    return orders;
  },
});
