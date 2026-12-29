// Sandbox entrypoint for predicted-crypto-week-02 (Node 22, stdlib only).
//
// The grader runs this offline with no environment secrets, twice, and
// expects byte-identical output. All it does is copy PREDICTED.json — the
// bind-by-receipt file at the repository root — into the output directory
// (MAKEFUN_OUTPUT_DIR, default /output). The source is looked up in
// MAKEFUN_BOT_DIR when set, then beside this file, then /bot.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.env.MAKEFUN_BOT_DIR ? join(process.env.MAKEFUN_BOT_DIR, 'PREDICTED.json') : null,
  join(here, 'PREDICTED.json'),
  '/bot/PREDICTED.json',
].filter((p) => p !== null);

const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error(`PREDICTED.json not found (looked in: ${candidates.join(', ')})`);
  process.exit(1);
}

const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log(`copied ${source} -> ${join(outputDir, 'PREDICTED.json')}`);
