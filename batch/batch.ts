// Exit-Value Index nightly batch. Measures what the top Solana tokens (by DEX reserve) actually sell
// for, and writes one snapshot of OUR computed numbers. Licence rule: no raw CoinGecko fields leave
// this process. CoinGecko only picks the universe and steers the engine; everything published is
// computed from onchain reserves, Jupiter quotes and mint accounts.
//
//   node index/batch.ts            full run (top 2,000)
//   LIMIT=40 node index/batch.ts   quick run
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { lookup } from 'node:dns/promises';
import { env } from '../engine/src/env.ts';
import { accounts, isCpOwner, mintInfo, readPool, sellOnPool, toCp, type MintInfo } from '../engine/src/reserves.ts';
import { quote, usdPrice, prewarmPrices } from '../engine/src/jupiter.ts';
import { topPools, tokenRisk } from '../engine/src/pools.ts';
import { grade } from '../engine/src/grade.ts';
import { maxSellAtImpact } from '../engine/src/cp.ts';
import { probeFee, USDC } from '../engine/src/index.ts';
import { tracked, sourcesNow } from '../engine/src/sources.ts';

const CAP = Number(process.env.LIMIT ?? 2000);
const SIZES = [1_000, 10_000, 100_000];
const MAX_IMPACT = 5;                       // the "sellable" line, % price impact
const SINGLE_POOL_SHARE = 0.8;
const WORKERS = Number(process.env.WORKERS ?? 6);
const OUT = process.env.INDEX_OUT ?? `${homedir()}/longtail/data/index`;
const DB = process.env.LONGTAIL_DB ?? `${homedir()}/longtail/data/trades.db`;
const SOL = 'So11111111111111111111111111111111111111112';
const MAJORS = new Set([SOL, USDC, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);

// ---------- universe (CoinGecko megafilter; internal) ----------
let calls = 0;
function spend() {
  calls++;
  try {
    const db = new DatabaseSync(DB); db.exec('PRAGMA busy_timeout=30000');
    const day = new Date().toISOString().slice(0, 10);
    db.prepare('INSERT INTO calls VALUES(?,?) ON CONFLICT(day) DO UPDATE SET n=n+1').run(day, 1); db.close();
  } catch {}
}
async function cg(path: string): Promise<any> {
  for (let a = 0; a < 4; a++) {
    spend();
    const r = await fetch('https://pro-api.coingecko.com/api/v3' + path, { headers: { 'x-cg-pro-api-key': env('CG_KEY') } });
    if (r.status === 429) { await sleep(1500 * (a + 1)); continue; }
    if (!r.ok) throw new Error(`coingecko ${r.status}`);
    return r.json();
  }
  throw new Error('coingecko rate limited');
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const num = (x: unknown) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
const sid = (r: any) => (r?.data?.id ?? '').replace(/^solana_/, '');

type Uni = { mint: string; reserveUsd: number; liq: number };
async function universe(): Promise<Uni[]> {
  const toks = new Map<string, number>();
  for (let p = 1; p <= 400 && toks.size < CAP * 3; p++) {
    const j = await cg(`/onchain/pools/megafilter?networks=solana&reserve_in_usd_min=5000&tx_count_min=24&sort=reserve_in_usd_desc&page=${p}`);
    const rows = j.data ?? [];
    if (!rows.length) break;
    for (const x of rows) {
      const a = x.attributes ?? {}, base = sid(x.relationships?.base_token);
      const reserve = num(a.reserve_in_usd) ?? 0, fdv = num(a.fdv_usd);
      const tx = a.transactions?.h24 ?? {};
      if (!base || MAJORS.has(base)) continue;
      if (fdv != null && (fdv > 1e11 || reserve > fdv * 2)) continue;          // junk filter (day-1 rules)
      if ((tx.buys ?? 0) + (tx.sells ?? 0) < 24) continue;
      toks.set(base, (toks.get(base) ?? 0) + reserve);
    }
  }
  // CoinGecko's top-by-reserve list is full of rugged pools with stale, inflated reserves. Gate on
  // Jupiter: it must price the token and see at least $5k of routable liquidity. Rank by that.
  const cand = [...toks.keys()], jl = new Map<string, number>();
  for (let i = 0; i < cand.length; i += 50) {
    const ids = cand.slice(i, i + 50);
    for (let a = 0; a < 3; a++) {
      const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${ids.join(',')}`).catch(() => null);
      await sleep(1100);
      if (!r || r.status === 429) { await sleep(2000 * (a + 1)); continue; }
      const j: any = await r.json().catch(() => ({}));
      for (const m of ids) { const x = j?.[m]; if (typeof x?.usdPrice === 'number' && (x.liquidity ?? 0) >= 5000) jl.set(m, x.liquidity); }
      break;
    }
  }
  console.log(`candidates ${cand.length}, jupiter-priced with >=$5k liquidity ${jl.size}`);
  return [...jl].map(([mint, liq]) => ({ mint, reserveUsd: toks.get(mint)!, liq }))
    .sort((a, b) => b.liq - a.liq).slice(0, CAP);
}

// ---------- token labels (Jupiter token list, public) ----------
type Meta = { symbol: string; name: string; icon: string | null; tags: string[] };
async function metas(mints: string[]): Promise<Map<string, Meta>> {
  const m = new Map<string, Meta>();
  for (let i = 0; i < mints.length; i += 100) {
    const ids = mints.slice(i, i + 100);
    try {
      const r = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${ids.join(',')}`);
      const j: any[] = r.ok ? await r.json() : [];
      for (const t of j) m.set(t.id, { symbol: t.symbol ?? '?', name: t.name ?? '', icon: t.icon ?? null, tags: t.tags ?? [] });
    } catch {}
    await sleep(1100);
  }
  return m;
}

// ---------- one token ----------
export type Exit = { usd: number; netUsd: number | null; impactPct: number | null };
export type Row = {
  mint: string; symbol: string; name: string; icon: string | null; cls: 'token' | 'stable' | 'lst';
  priceUsd: number; capUsd: number; exits: Exit[];
  sellableUsd: number; sellableSharePct: number; sellableLowerBound: boolean;
  method: 'local-cp' | 'routed-quote'; poolKind: string | null;
  grade: 'A' | 'B' | 'C' | 'D'; score: number; reasons: string[];
  lpRemoved: boolean; mintAuthority: boolean; freezeAuthority: boolean;
};

async function measure(u: Uni, mi: MintInfo, meta: Meta | undefined, prev: number | undefined, solPx: number): Promise<Row> {
  const px = await usdPrice(u.mint);
  if (!(px && px > 0)) throw new Error('no price');
  const [pools, risk] = await Promise.all([topPools(u.mint), tokenRisk(u.mint)]);
  const total = pools.reduce((a, p) => a + p.reserveUsd, 0);
  const top = pools[0];
  const share = top && total > 0 ? top.reserveUsd / total : 0;
  const owner = top ? (await accounts([top.address]))[0]?.owner : undefined;
  const s0 = top && owner && isCpOwner(owner) && share >= SINGLE_POOL_SHARE && !mi.unsafe.length
    ? await readPool(top.address, u.mint).catch(() => null) : null;

  let exits: Exit[], sellableUsd: number, lowerBound = false, method: Row['method'], flags: string[] = [], price = px;
  if (s0 && !s0.flags.some(f => f.startsWith('ext:')) && !s0.complete) {
    const s = await probeFee(s0);
    flags = s.flags;
    const quoteUsd = s.quoteMint === USDC ? 1 : await usdPrice(s.quoteMint);
    if (!quoteUsd) throw new Error('no quote-side price');
    price = (s.quote / s.base) * quoteUsd;           // pool mid, so sizes and impact use one price
    exits = SIZES.map(usd => {
      const sale = sellOnPool(s, usd / price);
      return { usd, netUsd: sale.out * quoteUsd, impactPct: sale.impactPct };
    });
    sellableUsd = maxSellAtImpact(toCp(s), MAX_IMPACT) * price;
    method = 'local-cp';
  } else {
    exits = [];
    for (const usd of SIZES) {
      const q = await quote(u.mint, USDC, BigInt(Math.floor((usd / px) * 10 ** mi.decimals)));
      const net = q ? Number(q.outAmount) / 1e6 : null;
      exits.push({ usd, netUsd: net, impactPct: net == null ? null : Math.max(0, (1 - net / usd) * 100) });
    }
    // Fit a constant-product depth to the largest informative quote: impact i at size x gives
    // reserve R = x(1-i)/i, so the sale at the 5% line is R * 0.05/0.95. Below 0.05% impact the
    // fit is noise, so we report a lower bound instead.
    const fit = [...exits].reverse().find(e => e.impactPct != null && e.impactPct >= 0.05 && e.impactPct < 60);
    if (fit) { const i = fit.impactPct! / 100; sellableUsd = (fit.usd * (1 - i) / i) * (MAX_IMPACT / 100) / (1 - MAX_IMPACT / 100); }
    else if (exits[2].impactPct != null && exits[2].impactPct < 0.05) { sellableUsd = 100_000 * 0.9995 / 0.0005 * 0.05 / 0.95; lowerBound = true; }
    else sellableUsd = 0;
    method = 'routed-quote';
  }

  const capUsd = mi.supply * price;
  const g = grade({
    method, jupiterGapPct: null, topPoolShare: share, top10Pct: risk.top10Pct,
    mintAuthority: mi.mintAuthority, freezeAuthority: mi.freezeAuthority,
    poolAgeHours: top?.createdAt ? (Date.now() - top.createdAt) / 36e5 : null, flags,
  });
  const sym = meta?.symbol ?? u.mint.slice(0, 4);
  const cls: Row['cls'] = Math.abs(price - 1) < 0.02 && /usd|eur|dai/i.test(sym + ' ' + (meta?.name ?? '')) ? 'stable'
    : (meta?.tags.includes('lst') || (/sol$/i.test(sym) && solPx > 0 && price / solPx > 0.95 && price / solPx < 2)) ? 'lst' : 'token';
  return {
    mint: u.mint, symbol: sym, name: meta?.name ?? '', icon: meta?.icon ?? null, cls,
    priceUsd: price, capUsd, exits, sellableUsd, sellableSharePct: capUsd > 0 ? Math.min(100, (sellableUsd / capUsd) * 100) : 0,
    sellableLowerBound: lowerBound, method, poolKind: s0?.kind ?? top?.dex ?? null,
    grade: g.grade, score: g.score, reasons: g.reasons,
    lpRemoved: prev != null && prev > 0 && u.reserveUsd < prev * 0.5,
    mintAuthority: mi.mintAuthority, freezeAuthority: mi.freezeAuthority,
  };
}

// ---------- run ----------
function writeJson(path: string, v: unknown) { writeFileSync(path + '.tmp', JSON.stringify(v)); renameSync(path + '.tmp', path); }
function readJson<T>(path: string, d: T): T { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return d; } }

async function main() {
  const t0 = Date.now();
  mkdirSync(OUT, { recursive: true });
  // internal state: yesterday's reserves for the LP-removal flag. Never published.
  const statePath = `${OUT}/state.internal.json`;
  const state = readJson<{ at: number; reserves: Record<string, number> }>(statePath, { at: 0, reserves: {} });
  const prevOk = Date.now() - state.at > 20 * 36e5 && Date.now() - state.at < 48 * 36e5;

  const uni = await universe();
  console.log(`universe ${uni.length} tokens (${calls} cg calls)`);
  const mints = uni.map(u => u.mint);
  const [meta, solPx] = await Promise.all([metas(mints), usdPrice(SOL)]);
  await prewarmPrices(mints);
  const mi = new Map<string, MintInfo>();
  for (let i = 0; i < mints.length; i += 100) {
    const chunk = mints.slice(i, i + 100);
    (await mintInfo(chunk)).forEach((m, k) => m && mi.set(chunk[k], m));
  }

  const rows: Row[] = []; const errs: Record<string, number> = {};
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < uni.length) {
      const u = uni[next++];
      try {
        const m = mi.get(u.mint); if (!m) throw new Error('no mint account');
        rows.push(await measure(u, m, meta.get(u.mint), prevOk ? state.reserves[u.mint] : undefined, solPx ?? 0));
      } catch (e) { const k = String((e as Error).message).slice(0, 40); errs[k] = (errs[k] ?? 0) + 1; }
      if (++done % 100 === 0) console.log(`${done}/${uni.length} ${Math.round((Date.now() - t0) / 1000)}s`);
    }
  }));

  // headline: share of listed (supply x price) value that can't be sold at the 5% line.
  // Long-tail tokens only: stables and liquid-staking tokens are excluded.
  const tok = rows.filter(r => r.cls === 'token' && r.capUsd > 0);
  const capSum = tok.reduce((a, r) => a + r.capUsd, 0);
  const sellSum = tok.reduce((a, r) => a + Math.min(r.sellableUsd, r.capUsd), 0);
  const haircut10k = tok.map(r => r.exits[1].netUsd == null ? 100 : (1 - r.exits[1].netUsd / 1e4) * 100).sort((a, b) => a - b);
  const shares = tok.map(r => r.sellableSharePct).sort((a, b) => a - b);
  const date = new Date().toISOString().slice(0, 10);
  const headline = {
    date, at: new Date().toISOString(), tokens: tok.length, capUsd: capSum, sellableUsd: sellSum,
    unsellablePct: capSum > 0 ? (1 - sellSum / capSum) * 100 : null,
    medianHaircut10kPct: haircut10k.length ? haircut10k[Math.floor(haircut10k.length / 2)] : null,
    // per-token view: the median token can exit this share of its listed value at the 5% line.
    // Not dominated by a few huge-supply tokens the way the dollar-weighted figure is.
    medianSellableSharePct: shares.length ? shares[Math.floor(shares.length / 2)] : null,
    grades: Object.fromEntries(['A', 'B', 'C', 'D'].map(g => [g, tok.filter(r => r.grade === g).length])),
    lpRemoved: tok.filter(r => r.lpRemoved).length,
  };
  rows.sort((a, b) => b.capUsd - a.capUsd);
  const snap = { version: 1, label: 'Solana DEX-executable', maxImpactPct: MAX_IMPACT, sizes: SIZES, headline, rows, sources: sourcesNow() };
  writeJson(`${OUT}/snapshot-${date}.json`, snap);
  writeJson(`${OUT}/latest.json`, snap);
  const hist = readJson<any[]>(`${OUT}/history.json`, []).filter(h => h.date !== date);
  hist.push({ date, unsellablePct: headline.unsellablePct, medianHaircut10kPct: headline.medianHaircut10kPct, medianSellableSharePct: headline.medianSellableSharePct, tokens: headline.tokens });
  writeJson(`${OUT}/history.json`, hist.slice(-400));
  if (!process.env.LIMIT) writeJson(statePath, { at: Date.now(), reserves: Object.fromEntries(uni.map(u => [u.mint, u.reserveUsd])) });

  const summary = { ...headline, errors: errs, rows: rows.length, cgCalls: calls, seconds: Math.round((Date.now() - t0) / 1000) };
  console.log(JSON.stringify(summary));
  return summary;
}

// ---------- nightly wrapper: wait for network, retry, always ping the owner ----------
async function waitForNetwork(host = 'pro-api.coingecko.com', tries = 30) {
  for (let i = 0; i < tries; i++) {
    try { await lookup(host); return true; } catch { await sleep(20_000); }
  }
  return false;
}
// Telegram DM via the WCKD bot (~/wckd/.env BOT_TOKEN, ~/wckd/state.json owner). Never throws.
async function ping(text: string) {
  try {
    const home = homedir();
    const e = Object.fromEntries(readFileSync(`${home}/wckd/.env`, 'utf8').split('\n')
      .filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
    const st = JSON.parse(readFileSync(`${home}/wckd/state.json`, 'utf8'));
    const chat = st.owner || st.home;
    if (!e.BOT_TOKEN || !chat) return;
    await fetch(`https://api.telegram.org/bot${e.BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    });
  } catch { /* alerting must never break the batch */ }
}
const fmt = (n: number | null | undefined, d = 1) => n == null ? '?' : n.toFixed(d);
async function nightly() {
  const ATTEMPTS = Number(process.env.ATTEMPTS ?? 3);
  let last: unknown;
  for (let a = 1; a <= ATTEMPTS; a++) {
    if (!(await waitForNetwork())) { last = new Error('no network for 10 min'); continue; }
    try {
      const s = await tracked(main);
      await ping(`exit-index nightly OK ${s.date}${a > 1 ? ` (attempt ${a})` : ''}\n${s.tokens} tokens, median sellable ${fmt(s.medianSellableSharePct, 2)}%, unsellable ${fmt(s.unsellablePct, 2)}%, ${s.seconds}s, ${s.cgCalls} cg calls`);
      return;
    } catch (e) {
      last = e; console.error(`attempt ${a} failed`, e);
      if (a < ATTEMPTS) await sleep(5 * 60_000);
    }
  }
  const msg = String((last as any)?.cause?.message ?? (last as Error)?.message ?? last).slice(0, 300);
  await ping(`exit-index nightly FAILED after ${ATTEMPTS} attempts: ${msg}\nrerun: launchctl kickstart -k gui/$(id -u)/xyz.seedless.exit-index`);
  process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) nightly();
