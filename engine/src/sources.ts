// Sources panel (item 2). Every upstream call a run makes is logged here by source and endpoint
// shape, so the page can show exactly what one run used. Request-scoped with AsyncLocalStorage, so
// concurrent requests never mix. Addresses, keys and query strings are stripped: only shapes leave.
import { AsyncLocalStorage } from 'node:async_hooks';

export type Source = { source: string; label: string; use: string; calls: number; endpoints: string[] };
const META: Record<string, { label: string; use: string }> = {
  coingecko: { label: 'CoinGecko onchain API', use: 'onchain pool, token and wallet data (exact endpoints below)' },
  jupiter: { label: 'Jupiter', use: 'routed quotes, the accuracy check against our maths' },
  rpc: { label: 'Solana mainnet RPC', use: 'onchain accounts read directly (exact methods below)' },
  tokensxyz: { label: 'tokens.xyz registry', use: 'solana foundation token registry listing and advisories' },
};
const ORDER = Object.keys(META);
const als = new AsyncLocalStorage<Map<string, Set<string> & { calls?: number }>>();
const ADDR = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

export function classify(url: string, body?: unknown): { source: string; endpoint: string } | null {
  let u: URL; try { u = new URL(url); } catch { return null; }
  const path = u.pathname.replace(ADDR, ':addr');
  if (u.hostname.endsWith('coingecko.com')) return { source: 'coingecko', endpoint: path.replace(/^\/api\/v3/, '') };
  if (u.hostname.endsWith('jup.ag')) return { source: 'jupiter', endpoint: path };
  if (u.hostname.endsWith('tokens.xyz')) return { source: 'tokensxyz', endpoint: path };
  if (typeof body === 'string' && body.includes('"jsonrpc"')) {
    try { const m = JSON.parse(body).method; if (typeof m === 'string') return { source: 'rpc', endpoint: m }; } catch {}
  }
  return null;
}

const orig = globalThis.fetch;
if (!(orig as any).__sources) {
  const wrapped = ((input: any, init?: any) => {
    const s = als.getStore();
    if (s) {
      const url = typeof input === 'string' ? input : input?.url ?? String(input);
      const c = classify(url, init?.body);
      if (c) { let e = s.get(c.source); if (!e) s.set(c.source, e = Object.assign(new Set<string>(), { calls: 0 })); e.add(c.endpoint); e.calls!++; }
    }
    return orig(input, init);
  }) as typeof fetch;
  (wrapped as any).__sources = true;
  globalThis.fetch = wrapped;
}

export const tracked = <T>(fn: () => Promise<T>) => als.run(new Map(), fn);

// What this request has used so far. Sources with no calls still show (cached data came from them).
export function sourcesNow(): Source[] {
  const s = als.getStore() ?? new Map();
  return ORDER.map(k => ({ source: k, ...META[k], calls: s.get(k)?.calls ?? 0, endpoints: [...(s.get(k) ?? [])].sort() }));
}
