// Publish step: nightly batch output -> site data. `node scripts/publish.ts [--deploy]`.
// Source: $LONGTAIL_DIR (default ~/longtail). Writes data/index.json (functions), public/data/*.json (pages).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { slimIndex } from '../lib/data.ts';
import { withRegistry } from '../lib/registry.ts';
import { tracked, sourcesNow } from '../engine/src/sources.ts';

const LT = process.env.LONGTAIL_DIR ?? join(homedir(), 'longtail');
const root = new URL('..', import.meta.url).pathname;
const read = (p: string) => JSON.parse(readFileSync(join(LT, p), 'utf8'));

let index = slimIndex(read('data/index/latest.json'));
if (!index.rows.length || !index.headline?.date) throw new Error('latest.json has no rows or headline, refusing to publish');
// Stale guard: a failed batch leaves yesterday's file; never redeploy it as today's.
const today = new Date().toISOString().slice(0, 10);
if (process.argv.includes('--require-today') && index.headline.date !== today) throw new Error(`latest.json is ${index.headline.date}, not ${today}: batch did not finish, refusing to publish`);

// Solana Foundation registry check (tokens.xyz). Never blocks a publish.
try { const reg = await tracked(async () => { index = await withRegistry(index); return sourcesNow().find((s) => s.source === 'tokensxyz'); });
  if (reg && index.sources) index.sources = index.sources.map((s) => s.source === 'tokensxyz' ? reg : s);
  console.log(`registry: ${index.headline.regListed}/${index.headline.regChecked} tokens listed`); }
catch (e) { console.warn(`registry skipped: ${(e as Error).message}`); }

const history = (read('data/index/history.json') as any[]).slice(-30).map((h) => ({
  date: h.date,
  tokens: h.tokens,
  unsellablePct: h.unsellablePct,
  medianSellableSharePct: h.medianSellableSharePct,
  medianHaircut10kPct: h.medianHaircut10kPct,
}));

// Accuracy: calibration aggregates from the engine baseline, backtest from the 2 Dec run (3,222 real sells >= $200).
const calibPath = 'engine/calib/baseline.json';
const calib = existsSync(join(LT, calibPath)) ? read(calibPath) : null;
const accuracy = {
  calibration: calib ? { at: calib.at, types: calib.types } : null,
  backtest: { at: '2026-12-02', sells: 3222, minUsd: 200, medianAbsErrPp: { pumpswap: 0.59, raydium: 0.26 }, biasPp: { pumpswap: 0.58 } },
};

mkdirSync(join(root, 'data'), { recursive: true });
mkdirSync(join(root, 'public/data'), { recursive: true });
const out = JSON.stringify(index);
writeFileSync(join(root, 'data/index.json'), out);
writeFileSync(join(root, 'public/data/rankings.json'), out);
writeFileSync(join(root, 'public/data/history.json'), JSON.stringify(history));
writeFileSync(join(root, 'public/data/accuracy.json'), JSON.stringify(accuracy));
console.log(`published ${index.headline.date}: ${index.rows.length} rows, ${(out.length / 1024).toFixed(0)} KB, ${history.length} days`);

// launchd has no shell PATH: run the vercel CLI with this node binary by absolute path.
const VERCEL = process.env.VERCEL_BIN ?? join(homedir(), '.nvm/versions/node/v24.4.1/bin/vercel');
const SCOPE = process.env.VERCEL_SCOPE ?? 'team_uWQHFQIRAnPbmC2mgEIIS3hz';
if (process.argv.includes('--deploy')) execFileSync(process.execPath, [VERCEL, '--prod', '--yes', '--scope', SCOPE], { cwd: root, stdio: 'inherit' });
