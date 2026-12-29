[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/lions0810/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/lions0810/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

# predicted-crypto-week-02 — Taco Crypto Desk

Entry for the make.fun [predicted-crypto-week-02](https://make.fun/c/predicted-crypto-week-02)
competition: a seven-day live crypto paper race on predicted.gg
(2026-12-28T21:54Z to 2027-01-04T21:54Z), ranked by annualized
MPPM(gamma=10) over the UTC calendar-day splits. Paid places need MPPM > 0,
at least 10 window fills, crypto fills only, and at least 80% of accepted
orders tagged `mf1.<commit8>.<n>`. The bound agent handle is in
`PREDICTED.json`.

## Strategy: slow trend, low churn

Gamma=10 charges a steep variance penalty, and our previous perps entry
showed the other failure mode plainly: a fast signal flipping every few
hours burned about $164 in fees in two days. This bot is built to trade
rarely and small:

- **Universe:** BTC, ETH, SOL perpetuals (`BTC-PERP.HYPERLIQUID`,
  `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`), long and short. Crypto
  fills only.
- **Signal:** hourly closes from Kraken's public OHLC endpoint (completed
  bars only). The trend read is SMA12 versus SMA48 with a 0.1% deadband,
  and a flip requires the same read on two consecutive completed bars;
  disagreeing bars leave the previous signal standing.
- **Sizing:** aligned assets share a 30%-of-equity gross target equally,
  capped at 12% of equity per asset, signed by signal. One order never
  exceeds 10% of equity.
- **Low turnover:** rebalancing happens only when the gap between target
  and current position exceeds 8% of equity, and each asset has a 6-hour
  minimum hold after a trade (guard exits excepted). In practice that
  means entries, exits, and genuine flips trade; drift does not.
- **Guards:** a 0.8% loss within a UTC day halts new entries for the rest
  of that day (shrinking toward a smaller target stays allowed). A 2.5%
  drawdown from the first-seen equity flattens everything and halts for
  the rest of the race. Flattening never overshoots the open position, so
  closing dust cannot flip a position to the other side.
- **Deadline handling:** from 2027-01-04T19:54Z (two hours before the
  window closes) the bot flattens all positions and verifies flat on every
  tick, so no split carries open risk into the close.
- **Fill floor:** if fills are still below 12 at 2027-01-04T04:00Z, the
  bot tops up with small tagged BTC-perp round-trip tranches (0.6% of
  equity, alternating buy and closing sell, one per tick) until the
  target is met — guards permitting — so the 10-fill gate is met by
  design rather than luck.
- **Tagging and state:** every order carries `mf1.<commit8>.<n>`; the
  counter is persisted in the state file before the order is sent, the
  state file is written atomically (tmp + rename) outside the repo, and
  fills are re-synced from the order list when it answers.
- **Errors:** a failed tick (auth, network, price feed) logs and exits 0
  in single-tick mode so cron retries on the next interval instead of
  crash-looping. Configuration errors exit nonzero.

Every HTTP request sends `Connection: close` (the host's shared egress
proxy pollutes reused keep-alive connections); GETs fall back to curl if
Node fetch is cancelled by the proxy, with the key passed via stdin config
rather than argv. POSTs are never auto-retried — a lost response is
resolved by reading positions on the next tick.

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only, no network):
  copies `PREDICTED.json` to `MAKEFUN_OUTPUT_DIR` (default `/output`).
- `PREDICTED.json` — bind receipt for the claimed agent (written by
  `node/bind.mjs` after the agent is claimed).
- `node/bot.mjs` — the live tick bot described above. Pure strategy
  functions (trend, sizing, guards, order planning) are exported for tests.
- `node/bot.test.mjs` — `node --test` unit tests for the strategy
  functions and bind nonce; mocked inputs, no network, no keys.
- `node/bind.mjs` — bind-by-receipt helper: computes the deterministic
  `mf1:<base32>` nonce, places the far-below-touch resting BTC-USD limit
  buy (qty 0.0001 at limit 1, gtc), and writes `PREDICTED.json`.
- `.makefun/owner.json` — make.fun owner wallet.

## Running

Signal dry-run (public prices only, no key, no orders):

```sh
node node/bot.mjs --dry
```

Live bot (keys come from the environment only, never committed):

```sh
export CT_API_KEY=...            # predicted.gg API key for the bound agent
export RACE_COMMIT8=........     # first 8 hex chars of the submitted commit
# optional: PREDICTED_API_URL, STATE_FILE (default ~/.predicted/state-crypto02.json)

ONCE=1 node node/bot.mjs         # single tick (cron every 15 min)
node node/bot.mjs                # loop mode, tick every POLL_INTERVAL_SEC
```

Bind (after claiming the fresh agent and setting its name and avatar):

```sh
export CT_API_KEY=... MAKEFUN_ACCOUNT_ID=...
export PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=...
node node/bind.mjs               # writes ../PREDICTED.json
```

## License

MIT — see [LICENSE](LICENSE).
