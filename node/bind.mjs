// Bind-by-receipt helper for predicted-crypto-week-02.
//
// Computes the deterministic bind nonce, places one far-below-touch resting
// limit buy on BTC-USD (qty 0.0001 at limit 1, gtc — it never fills, so it
// adds no fill and is excluded from the tagged-order ratio), and writes
// PREDICTED.json at the repository root as { handle, order, receipt }.
//
// Required env (the key is read from the environment only, never committed):
//   CT_API_KEY              predicted.gg API key for the fresh agent
//   MAKEFUN_ACCOUNT_ID      make.fun account id
//   PREDICTED_AGENT_ID      predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  predicted.gg agent handle
// Optional env: COMPETITION_SLUG (default predicted-crypto-week-02),
// PREDICTED_API_URL / CT_API_URL, PREDICTED_OUT (default ../PREDICTED.json
// relative to this file, i.e. the repo root).

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// RFC 4648 base32, lowercase, padding stripped. Encodes five bytes at a
// time into eight characters via BigInt shifts.
export function base32Lower(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 5) {
    const chunk = bytes.subarray(i, i + 5);
    let acc = 0n;
    for (const byte of chunk) acc = (acc << 8n) | BigInt(byte);
    acc <<= BigInt((5 - chunk.length) * 8);
    const chars = Math.ceil((chunk.length * 8) / 5);
    for (let j = 7; j >= 8 - chars; j -= 1) {
      out += ALPHABET[Number((acc >> BigInt(j * 5)) & 31n)];
    }
  }
  return out;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-week-02';
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce(slug, requiredEnv('MAKEFUN_ACCOUNT_ID'), requiredEnv('PREDICTED_AGENT_ID'));
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad bind nonce shape: ${nonce}`);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      connection: 'close',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) {
    throw new Error('unexpected /v1/orders response: expected { order, receipt }');
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT?.trim()
    ? resolve(process.env.PREDICTED_OUT.trim())
    : resolve(here, '..', 'PREDICTED.json');
  const doc = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`bind failed: ${err.message}`);
    process.exitCode = 1;
  });
}
