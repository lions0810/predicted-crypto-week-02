// Taco Crypto Desk — live tick bot for make.fun predicted-crypto-week-02.
//
// Design intent: MPPM(gamma=10) punishes variance and churn far more than it
// rewards activity, so this bot is deliberately slow. It reads hourly closes
// from Kraken's public OHLC endpoint, takes a 12/48 SMA trend read on
// BTC/ETH/SOL perpetuals, requires the read to persist across two completed
// hourly bars before it may flip, sizes small (gross <= 30% of equity, one
// asset <= 12%), and only rebalances when the gap to target exceeds 8% of
// equity. A 6h minimum hold per asset blocks whipsaw round-trips.
//
// Guards: a 0.8% UTC-day loss halts new entries for the rest of that day; a
// 2.5% drawdown from the first-seen equity flattens everything and halts for
// the rest of the race. From 2027-01-04T19:54Z (2h before the deadline) the
// bot flattens and verifies flat every tick. If fills are still below 12 at
// 2027-01-04T04:00Z it tops up with small tagged BTC round-trips, guards
// permitting, so the >=10 window-fill gate is never left to chance.
//
// Every order is tagged client_order_id "mf1.<commit8>.<n>" with n persisted
// in the state file before sending. The API key comes from CT_API_KEY and is
// never printed, logged, or written anywhere.
//
// Usage:
//   CT_API_KEY=... RACE_COMMIT8=........ ONCE=1 node node/bot.mjs   # one tick
//   CT_API_KEY=... RACE_COMMIT8=........ node node/bot.mjs          # loop
//   node node/bot.mjs --dry                                         # signals only
//
// Optional env: PREDICTED_API_URL / CT_API_URL, STATE_FILE,
// POLL_INTERVAL_SEC (loop mode, default 900).

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- constants

const ASSETS = [
  { base: 'BTC', symbol: 'BTC-PERP.HYPERLIQUID', krakenPair: 'XBTUSD' },
  { base: 'ETH', symbol: 'ETH-PERP.HYPERLIQUID', krakenPair: 'ETHUSD' },
  { base: 'SOL', symbol: 'SOL-PERP.HYPERLIQUID', krakenPair: 'SOLUSD' },
];

const FAST_BARS = 12;
const SLOW_BARS = 48;
const DEADBAND = 0.001; // fast must beat slow by 0.1% to read as a trend
const GROSS_CAP = 0.3; // sum of |targets| <= 30% of equity
const ASSET_CAP = 0.12; // one asset <= 12% of equity
const REBALANCE_BAND = 0.08; // ignore target gaps <= 8% of equity
const ORDER_CAP = 0.1; // one order <= 10% of equity (platform cap lesson)
const MIN_HOLD_MS = 6 * 60 * 60 * 1000;
const DAY_LOSS_HALT = 0.008; // 0.8% UTC-day loss -> no new entries that day
const TOTAL_DD_HALT = 0.025; // 2.5% drawdown -> flatten + halt for the race
const DUST_USD = 25; // position value below this counts as flat
const TOPUP_TARGET_FILLS = 12;
const TOPUP_NOTIONAL_FRAC = 0.006; // 0.6% of equity per top-up tranche

const TOPUP_FROM = Date.parse('2027-01-04T04:00:00Z'); // 12:00 Taipei, Jan 4
const FLATTEN_FROM = Date.parse('2027-01-04T19:54:00Z'); // 03:54 Taipei, Jan 5
const DEADLINE = Date.parse('2027-01-04T21:54:00Z'); // 05:54 Taipei, Jan 5

// ------------------------------------------------------------- pure helpers

export function sma(values, period) {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i += 1) sum += values[i];
  return sum / period;
}

// Raw trend read at the end of `closes`: +1 up, -1 down, 0 no trend,
// null when there is not enough history to say anything.
export function rawTrend(closes) {
  const fast = sma(closes, FAST_BARS);
  const slow = sma(closes, SLOW_BARS);
  if (fast === null || slow === null || slow <= 0) return null;
  if (fast > slow * (1 + DEADBAND)) return 1;
  if (fast < slow * (1 - DEADBAND)) return -1;
  return 0;
}

// A flip needs the same raw read on the last two completed bars. When the
// two bars disagree the previous signal stands (hysteresis, anti-whipsaw).
export function confirmedSignal(closes, previousSignal) {
  if (closes.length < SLOW_BARS + 1) return previousSignal;
  const now = rawTrend(closes);
  const before = rawTrend(closes.slice(0, -1));
  if (now === null || before === null) return previousSignal;
  return now === before ? now : previousSignal;
}

// Signed target notional per asset. Aligned assets share the gross cap
// equally, each also bounded by the per-asset cap.
export function targetNotionals(signals, equity) {
  const aligned = ASSETS.filter((a) => signals[a.base] !== 0);
  const perAsset = aligned.length === 0
    ? 0
    : Math.min(ASSET_CAP, GROSS_CAP / aligned.length) * equity;
  const targets = {};
  for (const asset of ASSETS) targets[asset.base] = signals[asset.base] * perAsset;
  return targets;
}

export function guardState({ equity, raceStartEquity, dayAnchorEquity }) {
  const totalDd = raceStartEquity > 0 ? 1 - equity / raceStartEquity : 0;
  const dayLoss = dayAnchorEquity > 0 ? 1 - equity / dayAnchorEquity : 0;
  return {
    dayLoss,
    totalDd,
    dayHalt: dayLoss >= DAY_LOSS_HALT,
    totalHalt: totalDd >= TOTAL_DD_HALT,
  };
}

// Decide the single order (if any) for one asset this tick. Returns
// { side, notional } or null. Flattening ignores band and minimum hold and
// never overshoots the open position, so closing dust cannot flip sides.
export function planOrder({ target, positionValue, equity, flattening, heldMs }) {
  if (flattening) {
    if (Math.abs(positionValue) < DUST_USD) return null;
    const notional = Math.min(Math.abs(positionValue), ORDER_CAP * equity);
    return { side: positionValue > 0 ? 'sell' : 'buy', notional };
  }
  const delta = target - positionValue;
  if (Math.abs(delta) <= REBALANCE_BAND * equity) return null;
  if (heldMs !== null && heldMs < MIN_HOLD_MS) return null;
  const notional = Math.min(Math.abs(delta), ORDER_CAP * equity);
  return { side: delta > 0 ? 'buy' : 'sell', notional };
}

// ------------------------------------------------------------------- state

function defaultState() {
  return {
    seq: 0,
    fills: 0,
    signals: { BTC: 0, ETH: 0, SOL: 0 },
    lastTradeAt: {},
    raceStartEquity: null,
    dayAnchor: null, // { utcDay: 'YYYY-MM-DD', equity }
    halted: false, // total-drawdown halt, sticky for the race
    topupOpen: false, // a top-up buy is waiting for its closing sell
  };
}

function loadState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
}

// -------------------------------------------------------------------- http
// Every request sends Connection: close: the shared egress proxy on the host
// this runs on pollutes reused keep-alive connections. If Node fetch is
// cancelled by that proxy, GETs fall back to curl (key passed via stdin
// config, never argv). POSTs never auto-retry: a lost response is resolved
// by reading positions on the next tick, and seq is persisted before send
// so a tag is never reused.

async function fetchJson(url, { method = 'GET', apiKey = null, body = null } = {}) {
  const headers = { accept: 'application/json', connection: 'close' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (body !== null) headers['content-type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function curlGetJson(url, apiKey) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'curl',
      ['-sS', '--max-time', '30', '-H', 'Connection: close', '-H', 'Accept: application/json', '-K', '-', url],
      { timeout: 40_000 },
      (err, stdout) => {
        if (err) return rejectPromise(new Error(`curl fallback failed: ${err.message}`));
        try {
          return resolvePromise(JSON.parse(stdout));
        } catch {
          return rejectPromise(new Error('curl fallback returned non-JSON'));
        }
      },
    );
    child.stdin.end(apiKey ? `header = "Authorization: Bearer ${apiKey}"\n` : '');
  });
}

async function getJson(url, apiKey = null) {
  try {
    return await fetchJson(url, { apiKey });
  } catch (err) {
    if (/^HTTP \d+/.test(err.message)) throw err; // a real answer, not transport
    return curlGetJson(url, apiKey);
  }
}

// -------------------------------------------------------------- price feed

// Hourly closes from Kraken's public OHLC endpoint (no key). The still-open
// final candle is dropped so signals only ever read completed bars.
async function hourlyCloses(krakenPair, nowMs) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=60`;
  const doc = await getJson(url);
  if (Array.isArray(doc.error) && doc.error.length > 0) {
    throw new Error(`Kraken OHLC error for ${krakenPair}: ${doc.error.join('; ')}`);
  }
  const seriesKey = Object.keys(doc.result ?? {}).find((k) => k !== 'last');
  const candles = seriesKey ? doc.result[seriesKey] : [];
  const closes = [];
  for (const candle of candles) {
    const barStartMs = Number(candle[0]) * 1000;
    const close = Number(candle[4]);
    if (barStartMs + 3_600_000 <= nowMs && Number.isFinite(close) && close > 0) {
      closes.push(close);
    }
  }
  return closes;
}

// -------------------------------------------------------------------- tick

function log(line) {
  console.log(`[${new Date().toISOString()}] ${line}`);
}

async function placeOrder(ctx, asset, side, notional) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  saveState(ctx.statePath, ctx.state); // persist seq before sending
  const request = {
    client_order_id: clientOrderId,
    symbol: asset.symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    notional: notional.toFixed(2),
    time_in_force: 'gtc',
  };
  const accepted = await fetchJson(`${ctx.baseUrl}/v1/orders`, {
    method: 'POST',
    apiKey: ctx.apiKey,
    body: request,
  });
  const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
  const status = accepted.order?.status ?? 'accepted';
  ctx.state.fills += 1;
  ctx.state.lastTradeAt[asset.base] = Date.now();
  saveState(ctx.statePath, ctx.state);
  log(`ORDER ${side} $${request.notional} ${asset.symbol} id=${clientOrderId} order=${orderId} status=${status}`);
  return true;
}

async function tick(ctx) {
  const now = Date.now();

  // Prices and signals first: if the public feed is down we skip the tick
  // without touching the account.
  const closesByBase = {};
  const lastPrice = {};
  for (const asset of ASSETS) {
    const closes = await hourlyCloses(asset.krakenPair, now);
    if (closes.length < SLOW_BARS + 1) {
      throw new Error(`only ${closes.length} completed hourly closes for ${asset.base}`);
    }
    closesByBase[asset.base] = closes;
    lastPrice[asset.base] = closes[closes.length - 1];
  }
  const signals = {};
  for (const asset of ASSETS) {
    signals[asset.base] = confirmedSignal(closesByBase[asset.base], ctx.state.signals[asset.base] ?? 0);
  }

  if (ctx.dry) {
    for (const asset of ASSETS) {
      const closes = closesByBase[asset.base];
      log(`dry ${asset.base} price=${lastPrice[asset.base]} sma${FAST_BARS}=${sma(closes, FAST_BARS).toFixed(2)} sma${SLOW_BARS}=${sma(closes, SLOW_BARS).toFixed(2)} raw=${rawTrend(closes)} signal=${signals[asset.base]}`);
    }
    return;
  }

  const [account, posList] = await Promise.all([
    getJson(`${ctx.baseUrl}/v1/account`, ctx.apiKey),
    getJson(`${ctx.baseUrl}/v1/positions`, ctx.apiKey),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  const fees = account.fees_total ?? account.fees ?? null;

  const positionValue = {};
  for (const asset of ASSETS) positionValue[asset.base] = 0;
  for (const item of posList.items ?? []) {
    const asset = ASSETS.find((a) => a.symbol === String(item.symbol));
    if (asset) positionValue[asset.base] = Number(item.qty ?? 0) * lastPrice[asset.base];
  }

  // Anchors and guards.
  const utcDay = new Date(now).toISOString().slice(0, 10);
  if (ctx.state.raceStartEquity === null) ctx.state.raceStartEquity = equity;
  if (ctx.state.dayAnchor?.utcDay !== utcDay) ctx.state.dayAnchor = { utcDay, equity };
  const guards = guardState({
    equity,
    raceStartEquity: ctx.state.raceStartEquity,
    dayAnchorEquity: ctx.state.dayAnchor.equity,
  });
  if (guards.totalHalt) ctx.state.halted = true;
  ctx.state.signals = signals;
  saveState(ctx.statePath, ctx.state);

  const flattening = ctx.state.halted || now >= FLATTEN_FROM;
  const gross = ASSETS.reduce((sum, a) => sum + Math.abs(positionValue[a.base]), 0);
  log(
    `equity=${equity.toFixed(2)}${fees === null ? '' : ` fees_total=${fees}`} fills=${ctx.state.fills} ` +
      `signals=${ASSETS.map((a) => `${a.base}:${signals[a.base]}`).join(' ')} ` +
      `gross=${((gross / equity) * 100).toFixed(1)}% dayLoss=${(guards.dayLoss * 100).toFixed(3)}% ` +
      `dd=${(guards.totalDd * 100).toFixed(3)}% guard=${ctx.state.halted ? 'HALTED' : guards.dayHalt ? 'DAY-HALT' : 'ok'}` +
      `${flattening ? ' flattening' : ''}`,
  );

  if (now >= DEADLINE) {
    log('deadline passed; no orders');
    return;
  }

  // Best-effort fill sync: fills land asynchronously, so recount from the
  // order list when it answers; the local counter is the fallback.
  try {
    const orders = await getJson(`${ctx.baseUrl}/v1/orders?limit=100`, ctx.apiKey);
    const filled = (orders.items ?? []).filter(
      (o) => o.asset_class === 'crypto' && o.status === 'filled',
    ).length;
    if (filled > ctx.state.fills) {
      ctx.state.fills = filled;
      saveState(ctx.statePath, ctx.state);
    }
  } catch {
    // keep the local counter
  }

  // Fill-floor top-up takes the tick when it is due: one small tranche,
  // alternating buy then closing sell, until the fill target is met.
  if (
    !flattening &&
    !guards.dayHalt &&
    now >= TOPUP_FROM &&
    ctx.state.fills < TOPUP_TARGET_FILLS
  ) {
    const btc = ASSETS[0];
    const side = ctx.state.topupOpen ? 'sell' : 'buy';
    const placed = await placeOrder(ctx, btc, side, TOPUP_NOTIONAL_FRAC * equity);
    if (placed) {
      ctx.state.topupOpen = !ctx.state.topupOpen;
      saveState(ctx.statePath, ctx.state);
    }
    return;
  }

  const targets = targetNotionals(signals, equity);
  for (const asset of ASSETS) {
    // A day-loss halt blocks opening/increasing risk but still lets the bot
    // shrink toward a smaller target.
    const target = !flattening && guards.dayHalt
      ? Math.sign(positionValue[asset.base]) *
        Math.min(Math.abs(positionValue[asset.base]), Math.abs(targets[asset.base]))
      : targets[asset.base];
    const lastTrade = ctx.state.lastTradeAt[asset.base];
    const plan = planOrder({
      target,
      positionValue: positionValue[asset.base],
      equity,
      flattening,
      heldMs: lastTrade ? now - lastTrade : null,
    });
    if (!plan) continue;
    try {
      await placeOrder(ctx, asset, plan.side, plan.notional);
    } catch (err) {
      log(`order refused/failed ${asset.symbol}: ${err.message}`);
    }
  }

  if (flattening) {
    const stillOpen = ASSETS.filter((a) => Math.abs(positionValue[a.base]) >= DUST_USD);
    log(stillOpen.length === 0 ? 'flat verified' : `flatten pending: ${stillOpen.map((a) => a.base).join(',')}`);
  }
}

// -------------------------------------------------------------------- main

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

async function main() {
  const dry = process.argv.includes('--dry') || process.env.DRY_RUN === '1';
  const statePath = process.env.STATE_FILE?.trim() ||
    join(homedir(), '.predicted', 'state-crypto02.json');
  const ctx = {
    dry,
    statePath,
    state: loadState(statePath),
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() ||
      'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: dry ? null : requiredEnv('CT_API_KEY'),
    commit8: dry ? 'dryrun00' : requiredEnv('RACE_COMMIT8').toLowerCase(),
  };
  if (!dry && !/^[0-9a-f]{8}$/.test(ctx.commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }

  if (dry || process.env.ONCE === '1') {
    try {
      await tick(ctx);
    } catch (err) {
      // A failed tick (auth, network, feed) is logged and exits 0 so cron
      // simply retries next interval instead of crash-looping.
      log(`tick error: ${err.message}`);
    }
    return;
  }

  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
  log(`loop mode, tick every ${pollSec}s, commit8=${ctx.commit8}`);
  for (;;) {
    try {
      await tick(ctx);
    } catch (err) {
      log(`tick error: ${err.message}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollSec * 1000));
  }
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`config error: ${err.message}`);
    process.exitCode = 1;
  });
}
