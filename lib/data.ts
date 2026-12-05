// Site data: the slim row shape the pages render, built from ~/longtail/data/index/latest.json.
// Only derived numbers leave this module: no raw price, icon or other upstream (CoinGecko) fields.
import { readFileSync } from 'node:fs';

export type Grade = 'A' | 'B' | 'C' | 'D';

// One token as the site sees it.
export type Row = {
  mint: string;
  sym: string;
  name: string;
  cls: 'token' | 'stable' | 'lst';
  cap: number;          // listed value, USD, rounded
  sell: number;         // USD sellable at <= 5% price impact, rounded
  share: number;        // sell / cap, percent
  lb: boolean;          // sellable is a lower bound (deepest size still under 5%)
  imp: (number | null)[]; // impact % for a sell of each size in Index.sizes
  meth: 'quote' | 'model';
  pool: string;
  g: Grade;
  score: number;
  why: string[];
  lp: boolean;          // LP removed in the last day
  ma: boolean;          // mint authority live
  fa: boolean;          // freeze authority live
  reg?: 0 | 1;          // in the Solana Foundation token registry (tokens.xyz); absent = not checked
  rg?: 'A' | 'B' | 'C'; // registry risk grade
  adv?: 'caution' | 'compromised' | 'blocked'; // registry advisory
};

export type Headline = {
  date: string;
  at: string;
  tokens: number;
  capUsd: number;
  sellableUsd: number;
  unsellablePct: number;
  medianSellableSharePct: number;
  medianHaircut10kPct: number;
  grades: Record<Grade, number>;
  lpRemoved: number;
  regChecked?: number;  // tokens (cls token) checked against the registry
  regListed?: number;   // of those, how many are registered
};

export type Source = { source: string; label: string; use: string; calls: number; endpoints: string[] };
export type Index = { version: number; label: string; maxImpactPct: number; sizes: number[]; headline: Headline; rows: Row[]; sources?: Source[] };

const sig = (n: number) => (n === 0 ? 0 : Number(n.toPrecision(4)));

// Raw batch row -> site row. Takes an allow-list of fields, so anything new upstream stays out by default.
export function slim(raw: any, sizes: number[]): Row {
  const exits: any[] = raw.exits ?? [];
  return {
    mint: String(raw.mint),
    sym: String(raw.symbol ?? '').slice(0, 24),
    name: String(raw.name ?? '').slice(0, 64),
    cls: raw.cls === 'stable' || raw.cls === 'lst' ? raw.cls : 'token',
    cap: Math.round(raw.capUsd ?? 0),
    sell: Math.round(raw.sellableUsd ?? 0),
    share: sig(raw.sellableSharePct ?? 0),
    lb: !!raw.sellableLowerBound,
    imp: sizes.map((usd) => {
      const e = exits.find((x) => x.usd === usd);
      return e && Number.isFinite(e.impactPct) ? sig(e.impactPct) : null;
    }),
    meth: raw.method === 'routed-quote' ? 'quote' : 'model',
    pool: String(raw.poolKind ?? ''),
    g: (['A', 'B', 'C', 'D'].includes(raw.grade) ? raw.grade : 'D') as Grade,
    score: Math.round(raw.score ?? 0),
    why: Array.isArray(raw.reasons) ? raw.reasons.map(String) : [],
    lp: !!raw.lpRemoved,
    ma: !!raw.mintAuthority,
    fa: !!raw.freezeAuthority,
  };
}

// Only known fields of the batch's sources list reach the site.
export function slimSources(raw: unknown): Source[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((s: any) => ({ source: String(s.source), label: String(s.label), use: String(s.use),
    calls: Number(s.calls) || 0, endpoints: Array.isArray(s.endpoints) ? s.endpoints.map(String).slice(0, 12) : [] }));
}

export function slimIndex(raw: any): Index {
  const sizes: number[] = raw.sizes ?? [1000, 10000, 100000];
  return {
    version: raw.version,
    label: raw.label,
    maxImpactPct: raw.maxImpactPct,
    sizes,
    headline: raw.headline,
    sources: slimSources(raw.sources),
    rows: (raw.rows ?? []).map((r: any) => slim(r, sizes)).sort((a: Row, b: Row) => b.cap - a.cap),
  };
}

let cached: { index: Index; byMint: Map<string, Row> } | null = null;

export function load(): { index: Index; byMint: Map<string, Row> } {
  if (cached) return cached;
  const index: Index = JSON.parse(readFileSync(new URL('../data/index.json', import.meta.url), 'utf8'));
  cached = { index, byMint: new Map(index.rows.map((r) => [r.mint, r])) };
  return cached;
}

export const isMint = (s: string | null | undefined): s is string => !!s && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

export function usd(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`;
  return `$${Math.round(n)}`;
}

export function pct(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '–';
  if (n === 0) return "0%";
  if (n > 0 && n < 0.01) return '<0.01%';
  if (n >= 10) return `${Math.round(n)}%`;
  return `${n.toFixed(n >= 1 ? 1 : 2)}%`;
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const label = (r: Row) => (r.sym ? `$${r.sym}` : `${r.mint.slice(0, 4)}…${r.mint.slice(-4)}`);
