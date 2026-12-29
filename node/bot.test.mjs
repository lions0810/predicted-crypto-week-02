// Unit tests for the pure strategy functions and the bind nonce.
// No network, no keys:  node --test node/bot.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { base32Lower, bindNonce } from './bind.mjs';
import {
  confirmedSignal,
  guardState,
  planOrder,
  rawTrend,
  sma,
  targetNotionals,
} from './bot.mjs';

const rising = Array.from({ length: 60 }, (_, i) => 100 + i);
const falling = Array.from({ length: 60 }, (_, i) => 200 - i);
const flat = Array.from({ length: 60 }, () => 100);

test('sma needs a full period', () => {
  assert.equal(sma([1, 2, 3], 4), null);
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
});

test('rawTrend reads up, down, flat, and thin history', () => {
  assert.equal(rawTrend(rising), 1);
  assert.equal(rawTrend(falling), -1);
  assert.equal(rawTrend(flat), 0);
  assert.equal(rawTrend(rising.slice(0, 20)), null);
});

test('confirmedSignal flips only when two bars agree', () => {
  assert.equal(confirmedSignal(rising, 0), 1);
  assert.equal(confirmedSignal(falling, 1), -1);
  // One strong final bar after a flat stretch: last bar reads up, the bar
  // before it does not, so the previous signal stands.
  const spike = [...flat.slice(0, 59), 130];
  assert.equal(rawTrend(spike), 1);
  assert.equal(confirmedSignal(spike, 0), 0);
  assert.equal(confirmedSignal(flat.slice(0, 30), -1), -1); // thin data: hold
});

test('targetNotionals respect gross and per-asset caps', () => {
  const equity = 100_000;
  const all = targetNotionals({ BTC: 1, ETH: -1, SOL: 1 }, equity);
  assert.equal(all.BTC, 10_000); // 30% gross split three ways
  assert.equal(all.ETH, -10_000);
  const one = targetNotionals({ BTC: -1, ETH: 0, SOL: 0 }, equity);
  assert.equal(one.BTC, -12_000); // per-asset cap binds for a lone signal
  assert.equal(one.ETH, 0);
});

test('guardState trips at the documented loss levels', () => {
  const calm = guardState({ equity: 99_500, raceStartEquity: 100_000, dayAnchorEquity: 100_000 });
  assert.equal(calm.dayHalt, false);
  assert.equal(calm.totalHalt, false);
  const badDay = guardState({ equity: 99_100, raceStartEquity: 100_000, dayAnchorEquity: 100_000 });
  assert.equal(badDay.dayHalt, true); // 0.9% day loss
  assert.equal(badDay.totalHalt, false);
  const badRace = guardState({ equity: 97_400, raceStartEquity: 100_000, dayAnchorEquity: 97_500 });
  assert.equal(badRace.totalHalt, true); // 2.6% total drawdown
});

test('planOrder enforces band, minimum hold, cap, and flatten rules', () => {
  const equity = 100_000;
  // Gap inside the 8% band: no trade.
  assert.equal(planOrder({ target: 10_000, positionValue: 4_000, equity, flattening: false, heldMs: null }), null);
  // Entry from flat trades, capped at 10% of equity.
  assert.deepEqual(
    planOrder({ target: 12_000, positionValue: 0, equity, flattening: false, heldMs: null }),
    { side: 'buy', notional: 10_000 },
  );
  // Minimum hold blocks a flip one hour after the last trade.
  assert.equal(
    planOrder({ target: -10_000, positionValue: 10_000, equity, flattening: false, heldMs: 3_600_000 }),
    null,
  );
  // Flatten ignores band and hold, never overshoots, dust counts as flat.
  assert.deepEqual(
    planOrder({ target: 0, positionValue: -3_000, equity, flattening: true, heldMs: 0 }),
    { side: 'buy', notional: 3_000 },
  );
  assert.equal(planOrder({ target: 0, positionValue: 10, equity, flattening: true, heldMs: 0 }), null);
});

test('base32Lower matches RFC 4648 vectors, lowercase unpadded', () => {
  assert.equal(base32Lower(Buffer.from('f')), 'my');
  assert.equal(base32Lower(Buffer.from('fo')), 'mzxq');
  assert.equal(base32Lower(Buffer.from('foo')), 'mzxw6');
  assert.equal(base32Lower(Buffer.from('foob')), 'mzxw6yq');
  assert.equal(base32Lower(Buffer.from('fooba')), 'mzxw6ytb');
  assert.equal(base32Lower(Buffer.from('foobar')), 'mzxw6ytboi');
});

test('bindNonce has the required shape and is deterministic', () => {
  const nonce = bindNonce('predicted-crypto-week-02', 'acct_123', 'agt_456');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, bindNonce('predicted-crypto-week-02', 'acct_123', 'agt_456'));
  assert.notEqual(nonce, bindNonce('predicted-crypto-week-02', 'acct_123', 'agt_999'));
});
