import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../engine/src/sources.ts';
import { slimSources } from '../lib/data.ts';

test('classify strips addresses and keys', () => {
  assert.deepEqual(classify('https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/So11111111111111111111111111111111111111112/pools?page=1'),
    { source: 'coingecko', endpoint: '/onchain/networks/solana/tokens/:addr/pools' });
  assert.deepEqual(classify('https://rpc.example/?api-key=secret', '{"jsonrpc":"2.0","method":"getMultipleAccounts"}'), { source: 'rpc', endpoint: 'getMultipleAccounts' });
});

test('slimSources keeps known fields only', () => {
  const s = slimSources([{ source: 'coingecko', label: 'CoinGecko', use: 'x', calls: '7', endpoints: ['/a'], key: 'leak' }]);
  assert.deepEqual(s, [{ source: 'coingecko', label: 'CoinGecko', use: 'x', calls: 7, endpoints: ['/a'] }]);
  assert.deepEqual(slimSources(undefined), []);
});
