# Exit-Value Index

How much of each Solana long-tail token you could actually sell, and how much would just disappear into price impact.

**The guarantee:** every number is computed from onchain pool reserves and live Jupiter quotes, graded A to D for how far to trust it, and backtested against 3,222 real sells.

Live: https://exit-index.seedlesslabs.xyz

Every night it measures up to 2,000 active Solana tokens. For each one it works out how much USDC you could sell within 5% price impact, compares that with the token's listed market value, and ranks the results. The headline is the median sellable share. Most long-tail "value" can't be sold at the quoted price.

- **Rankings**: sortable and filterable, with a sellable sliver bar for every token
- **Token pages** (`/t/<mint>`): listed value against real exit value, impact at $1k / $10k / $100k, and a shareable OG card
- **Methodology** (`/methodology`): the method, a red-team section and accuracy figures. The calibration is against onchain pool reserves. The backtest covers 3,222 real sells of $200 or more: median error 0.26pp on Raydium and 0.59pp on PumpSwap
- **Grades A to D** show how far to trust a number. They are not a verdict on the token

Quotes come from onchain constant-product pool reserves where they can, and from Jupiter's routed quote otherwise. Token data is [powered by CoinGecko](https://www.coingecko.com/en/api). Each night every coin is also checked against the Solana Foundation token registry ([tokens.xyz](https://www.tokens.xyz/)): registered or not, registry risk grade, and any live advisory. Tonight's split: 9% of coins are registered, and the typical registered coin can sell 5× more of its price tag.

![home](docs/1-home.png)
![trend, registry split, rankings](docs/2-rankings.png)
![token page](docs/3-token.png)

Companion app: [Bag Exit](https://bag-exit.seedlesslabs.xyz) scans a wallet and builds a staged sell plan from the same engine.

## Layout

- `batch/batch.ts` the nightly batch: picks the universe from CoinGecko, measures every token, writes the night's index
- `engine/` the exit-value engine: constant-product reserves math, pool picks, Jupiter quotes, confidence grade, plus calibration (`engine/calib/`)
- `scripts/publish.ts` turns a night's output into site data and deploys
- `public/`, `api/`, `server.ts` the site

## How the CoinGecko API is used

All calls run in the nightly batch (`batch/batch.ts` and `engine/src/pools.ts`), server-side. The key never ships to the site; the site serves only our computed numbers.

| endpoint | used for |
|---|---|
| `onchain/pools/megafilter?networks=solana` | the token universe: active Solana pools above a reserve floor, up to 2,000 tokens a night |
| `onchain/networks/solana/tokens/{mint}/pools` | the deepest pools per token, where sellable value is computed |
| `onchain/networks/solana/tokens/{mint}/info` | supply, metadata and listed value inputs |
| `onchain/networks/solana/pools/{pool}/trades` | real sells of $200+ for the accuracy backtest |

## How Solana is used

- **Onchain reserves** via `getMultipleAccounts`: pool vaults and mints are read straight from chain, so sellable value on constant-product pools (pump.fun, PumpSwap, Raydium CP) is exact math on live reserves, fees included.
- **Jupiter quotes** for routed tokens, and as a cross-check on the local math.
- **Solana Foundation token registry** ([tokens.xyz](https://www.tokens.xyz/)) for the registered vs not split and risk grades.
- Every number on the site is about Solana tokens and Solana liquidity.

## What is new (Long Tail hackathon)

All of it. First commit inside the 1-15 Dec build window. The exit-value engine is our own, written in the window, and shared with the sister entry [Bag Exit](https://github.com/seedless-labs/bag-exit) (trading track).

## Run

View the site locally with no keys (the last published night is in `public/`):

```
npm install
node server.ts                           # http://localhost:8788
```

Rerun the pipeline yourself (needs `CG_KEY` and `SOLANA_RPC`, see `.env.example`). A sample run takes ~30s and writes `./out/latest.json`:

```
set -a; . ./.env; set +a
npm run batch:sample                     # 60-token sample: coingecko megafilter -> jupiter gate -> onchain reserves -> index
npm run batch                            # the full nightly universe (up to 2,000 tokens)
```

Nightly pipeline on our machine:

```
node scripts/publish.ts                  # nightly batch output (~/longtail) -> site data
node scripts/publish.ts --require-today --deploy
npm test
```

`scripts/nightly.sh` runs at 02:45 under launchd, after the 02:00 batch. It deploys only if today's batch finished, and raises a macOS notification on failure.

Data from [CoinGecko](https://www.coingecko.com/en/api), credited on every page.

Not financial advice.
