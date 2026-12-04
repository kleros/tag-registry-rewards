# Tag Registry Rewards 2.0

Unified reward pipeline combining:

- tag fetching from `tag-registry-rewards`
- transaction counts from Envio HyperSync (EVM) and Solana JSON-RPC, both free
  (Dune is still available as an option, see [Transaction counts](#transaction-counts))

The `generate` and `send` steps stay compatible with the old reward flow.

## Install

```bash
cp .env.example .env
yarn
```

If `yarn install` fails with OpenSSL/cipher errors on Windows, use Node 18 + npm:

```bash
nvm install 18.20.5
nvm use 18.20.5
npm install
npx tsc --noEmit
```

The EVM tx counts use `@envio-dev/hypersync-client`, a native module built for
macOS and Linux only: on Windows, run `fetch`, `all` and `prefetch` under WSL
(`EVM_TX_PROVIDER=dune` no longer avoids it from the November 2026 period: the
Tokens count reads HyperSync's logs, see
[Tokens: transactions that move the token](#tokens-transactions-that-move-the-token)).

Fill `.env` values:

- `ENVIO_API_TOKEN` (EVM tx counts; free token at https://envio.dev/app/api-tokens)
- `SOLANA_RPC_URLS` (optional; comma-separated Solana RPC URLs, defaults to the
  public endpoint; add free Helius and Alchemy URLs, see [Transaction counts](#transaction-counts))
- `REWARD_FORMULA_ADDRESS_TAGS` (expression formula for Address Tags registry)
- `REWARD_FORMULA_TOKENS` (expression formula for Tokens registry)
- `REWARD_FORMULA_DOMAINS` (expression formula for Domains registry)
- `REWARD_REDISTRIBUTE_CAPPED_ADDRESS_TAGS` (`true` or `false`)
- `REWARD_REDISTRIBUTE_CAPPED_TOKENS` (`true` or `false`)
- `REWARD_REDISTRIBUTE_CAPPED_DOMAINS` (`true` or `false`)
- `SOLANA_TX_DIVIDER` (number `>= 1`; applied in `generate` before formula evaluation)
- `REWARD_TOKENS_TX_CAP` (optional, default `50000`) and
  `REWARD_TOKENS_TRANSFER_COUNT_SINCE` (optional, default `2026-11-01`): the
  Tokens count from the November 2026 period, see
  [Tokens: transactions that move the token](#tokens-transactions-that-move-the-token)
- `SOLANA_TX_LOOKBACK_DAYS` (`0`/empty for all-time; a positive N-day window is only supported by the Dune provider)
- wallet settings are required only for `send`: `WALLET_PRIVATE_KEY` (commented
  out in `.env.example`) only to sign, so it can stay out of `.env` the rest of
  the time, and `--dry-run --from <wallet>` never needs it
- all tx-count settings, including the optional Dune ones, are listed commented
  out in `.env.example`

Formula syntax:

- supported operators: `+`, `-`, `*`, `/`, parentheses
- supported function: `sqrt(...)`
- supported variables:
  - `reward_pool`
  - `total_submissions`
  - `token_tx` (alias of `txns_with_contract`)
  - `txns_with_contract`
  - `total_txns_with_all_contracts`
  - `sum_sqrt_total_txns_with_all_contracts`
- default formula (same logic as before):
  - `(reward_pool/(2*total_submissions)) + ((reward_pool*txns_with_contract)/(2*total_txns_with_all_contracts))`
- Tokens formula from the October 2026 period (half by share of transactions,
  half by square root; it was `0.1` and `0.9` until September 2026):
  - `((token_tx/total_txns_with_all_contracts)*0.5*reward_pool) + ((sqrt(token_tx)/sum_sqrt_total_txns_with_all_contracts)*0.5*reward_pool)`
- `generate` prints the three formulas it applies and records them in its
  manifest (`<runId>_generate_manifest.json`), so a payout's formulas can be
  checked before it is sent and afterwards
- each registry has its own formula and redistribution toggle
- capped reward redistribution toggle (per registry):
  - `true`: current behavior, recursively redistributes leftover stipend until no entry is above `MAX_REWARD`
  - `false`: one-pass cap only (`min(formula_reward, MAX_REWARD)`), no recursive redistribution
- Solana reducer:
  - effective `txCount` for Solana entries is `floor(txCount / SOLANA_TX_DIVIDER)` before any formula math
  - non-Solana entries are not changed
- Tokens cap (from the November 2026 period): `token_tx` is the entry's own
  count (transactions that moved the token before its registration request;
  Solana: as above, after the divider), capped at `REWARD_TOKENS_TX_CAP`
  (50,000) before any formula math, the sums included. The formula itself is
  unchanged (`min(500, …)`, no redistribution); see
  [Tokens: transactions that move the token](#tokens-transactions-that-move-the-token)

## Transaction counts

`fetch` weights Address Tags and Domains rewards by each contract's **all-time
count of successful transactions sent to it**, counted up to the run, and so it
did Tokens rewards until October 2026. From the November 2026 period, Tokens
entries are paid on the transactions that moved the token before their
registration request instead, capped at 50,000: see
[Tokens: transactions that move the token](#tokens-transactions-that-move-the-token).
The all-time count is still taken for them (it shows in the audit CSV). The
counts are free:

| | EVM (14 chains) | Solana |
|---|---|---|
| Provider (default) | Envio HyperSync, `EVM_TX_PROVIDER=hypersync` | JSON-RPC, `SOLANA_TX_PROVIDER=rpc` |
| What is counted | top-level txs with `to` = address and `status = 1` (pre-Byzantium Ethereum, which has no status: `gasUsed < gas` or the receipt has logs, see below); on HyperEVM, user-signed txs only (see below) | signatures from `getSignaturesForAddress` with `err == null`; histories above 1.5M signatures estimated by sampling (below) |
| Key | `ENVIO_API_TOKEN` (free, required) | none; `SOLANA_RPC_URLS` to add free Helius/Alchemy URLs |
| Holders (Tokens) | — | distinct owners of token accounts holding a non-zero balance, as Jupiter and Solscan count holders (Jupiter's count when it already shows ≥ 5,000); an entry that is not a token mint gets 0 |

Ethereum receipts before Byzantium (block 4,370,000, October 2017) have no
status. A failed transaction then burnt all its gas and kept no logs, so one
counts as successful if it left gas unused or emitted a log. A success that used
exactly its gas limit and emitted nothing cannot be told apart from a failure
without traces (a paid HyperSync add-on) and is not counted. Dune does not
document how it marked these transactions, so whether the old query counted
them is unknown; no past payout included a contract that old.

These match the Dune queries used until September 2026 (`EVM_TX_PROVIDER=dune`
and `SOLANA_TX_PROVIDER=dune` still work with a paid Dune plan and
`DUNE_API_KEY`; each lane picks its provider on its own, and the Dune lanes keep
no cache, so `--max-minutes` and `prefetch` do not apply to them), with two
exceptions: HyperEVM system transactions are left out (below), and very large
Solana addresses outside the Tokens registry are estimated. Neither API can
return a count, so every matching transaction or signature is streamed and
counted. That takes time:

- **EVM:** about 0.7 billion matching transactions in September 2026. A free
  token allows 15 requests per minute (its rate-limit headers), shared by all
  chains, whatever the page size, so each request asks for up to
  `HYPERSYNC_MAX_ROWS_PER_REQUEST` rows (default 500,000; without it the server
  stops at ~5,500). `verify-counts` measures rows per request and prints the
  estimate. Requests are paced at `HYPERSYNC_REQUESTS_PER_MINUTE` (default 14).
- **Solana:** about 740 million signatures for September 2026's 53 counted
  token mints, 1,000 per call. Measured on 2026-10-06/07, Helius Free sustains
  ~5–6 `getSignaturesForAddress` calls/s, an Alchemy key ~0.5 (free) or ~7
  (the paid plan tried) before its compute-units-per-second limit, and the
  public RPC ~0.8. Listing all of it would take a day and a half, hence the
  sampling below. No free source returns a count: SQD's keyless portal does
  filter Solana transactions by account (`mentionsAccount`) but covers only
  ~500 recent slots per request and throttles, and the other keyless RPCs tried
  either keep no history or need a key. In `SOLANA_COUNT_MODE=exact`, addresses
  outside the Tokens registry above `SOLANA_ESTIMATE_ABOVE` signatures (default
  50M, e.g. Jupiter's program) are estimated with an older, less reliable probe
  estimator and flagged as `estimated` in the manifest.

**Run time and Solana sampling.** Neither lane can ask for a count, so the
work grows with the number of transactions. EVM costs one HyperSync request per
~435,000 transactions; Solana costs one call per 1,000 signatures. Counted from
scratch, September 2026 needed ~690M EVM transactions (1 h 47 min on the free
HyperSync tier) and ~740M Solana signatures, which take ~34 h to list on the
free keys (~32 h with a paid Alchemy key that allows ~7 calls/s).

So by default (`SOLANA_COUNT_MODE=auto`) Solana lists a history exactly only
when it is small (below `SOLANA_EXACT_BELOW`, 1.5M signatures) and estimates
larger ones by stratified sampling: a first pass maps the density of the
history (a quick 20-point pass first, so a range far below the threshold is
listed without the full map), it is cut into strata of equal mapped mass, and one window per stratum,
placed uniformly at random, is counted exactly and scaled up. The estimate is
unbiased; replayed on complete histories and checked against exact counts of 16
September mints, its typical error was ~10% per mint (worst ±25%) for ~1.5–2k
calls instead of up to ~120k. Most mints that large are capped at 500 PNK, so
the payout effect is small: two September runs moved the total by +570 and +732
PNK against the Dune payout (Tokens only) and no recipient by more than 1%.
Sampled counts are flagged `sampled` in the manifest. `SOLANA_COUNT_MODE=exact`
lists everything instead (a day or more for a busy month).

A cold September in auto mode took 2 h 29 min (Solana ~85k calls at ~10
calls/s on Helius Free + a paid Alchemy key + the public RPC; EVM 1 h 47 min in
parallel). Counts are cached, so addresses seen before only top up. To go
faster, raise the Solana calls per second (e.g. the Alchemy plan's compute
units per second) or the HyperSync tier.

`--max-minutes N` bounds the counting: both lanes stop before their next
request once N minutes have passed since counting started (fetching and
filtering the tags before it is not included), with progress saved; `fetch` and
`all` write nothing (exit code 2) and the next run continues. Like prefetch, it
needs the cache and the free providers. `yarn start --mode prefetch` counts the running month's tags so far
into the cache, so a month-end run after a prefetch only tops up.

Both run in parallel. Long histories are split across parallel requests
automatically. A Solana count ends only on an empty page, asked of a second URL
when there is one (so do the newest page and the search for where a history
starts before sampling), and every page is checked against its cursor: the providers
run different archives, and a short page can come back while older history
exists. A split starts below a transaction that need not involve the address;
an empty page there is trusted only from a URL that can find that transaction
(`getSignatureStatuses`), because older nodes answer `[]` for a cursor they do
not know instead of an error. Holder scans (`getProgramAccounts`) go to the public RPC first, the one
endpoint verified for them, and to the other URLs only if it refuses, so keep
`https://api.mainnet-beta.solana.com` in `SOLANA_RPC_URLS`. A URL that rejects
its key (HTTP 401/402/403) stops the run at start. Later in a run, a 403 or 410
takes only that method off the URL (plans and the public RPC refuse single
methods); a second refused method, or a 401/402, disables the URL.

**HyperEVM (999) counts user-signed transactions only.** HyperCore credits
arrive on HyperEVM as system transactions (gas price 0, sent from `0x2222…2222`
for HYPE or from `0x20…` addresses for linked spot tokens) that the block's
transaction root does not cover, and HyperSync, like the official RPC, does not
return them. This mainly affects contracts linked to HyperCore: in September
2026 such credits were 77% of the successful transactions sent to Circle's
CoreDepositWallet and 72% of those sent to UPUMP. Explorers such as
hyperevmscan.io include them, so their totals are higher. The manifest repeats
this note for chain 999.

They are left out on purpose (decided 2026-10-08). They are not part of the
block: its transaction root and gas used cover only user transactions, the
official RPC serves them only through `eth_getSystemTxsByBlockNumber`, and
providers that list them give them different hashes. Some are protocol
bookkeeping rather than user actions (the USDC-linked contract rebalancing with
its treasury). Dune's own labels advise excluding system senders from measures
of user activity. And no reliable free source lists them for all of history.
OP-stack deposits and Arbitrum internal transactions are different: they are in
the block, and they are counted. September 2026 was paid on Dune's counts,
which included them; leaving them out moved about 877 PNK within that month's
Token pool, so the change belongs in the next monthly post.

**Cache and resume.** Counts are stored per address with the block or signature
they cover, in `~/.cache/tag-registry-rewards/tx-counts` (`TX_COUNT_CACHE_DIR`),
outside `files/`. An interrupted fetch resumes where it stopped, still counting
up to the new run's tip (a sampled address keeps its map and the windows it
had counted), and later months only scan what is new for addresses
seen before. `TX_COUNT_CACHE=off` recounts everything from scratch. One run
at a time uses the cache (a second one stops). Ctrl+C or a closed terminal
releases its `.lock`; a run killed outright (`kill -9`, a crashed machine)
leaves it behind, and the next run stops and names the file to delete. The fetch
manifest records the provider,
cutoff block per chain, cache path and, for Solana, each address's method
(`exact`/`sampled`/`estimated`) and holder source.

**Check before paying.** Run this after setting the keys; it compares against
values counted independently and measures speed:

```bash
yarn start --mode verify-counts
```

- PNK on Ethereum through block 26,095,339 must give 63,785 successful
  (76,189 including failed)
- HyperSync must have every chain's history from block 0
- every Solana URL must serve history back to 2021, find a 2021 transaction by
  signature (`getSignatureStatuses` with `searchTransactionHistory`), and count
  CIGR up to 2026-10-01 exactly (45,869 successful / 51,840 signatures) on its own
- every Solana URL should refuse an unknown `before` cursor (an empty answer is
  reported as INFO, since fetch then looks the cursor up; a page fails), and with
  several URLs all of them must return the same 1,000-signature USDC window in
  the same order
- HTC on Solana up to the March 2026 run must give 125,037 successful / 172,105
  signatures
- HyperSync must return no HyperEVM system transactions in a 300-block sample
  where SQD lists 75
- The DAO before Byzantium must give 160,073 successful if HyperSync carries a
  status for those receipts, or exactly 160,065 with the gas-or-logs rule if it
  does not (8 successes used their whole gas limit and emitted no log)
- it also prints a rows-per-request throughput sample, with the projected EVM
  run time

### Tokens: transactions that move the token

The December 2026 Scout incentives post announced it for December, and the
team paid November 2026 on it too: from the November 2026 period, a Kleros
Token Registry entry is paid on the transactions that move the token, not on
the transactions sent to it:

| | EVM | Solana |
|---|---|---|
| What counts | distinct transactions holding at least one ERC-20 `Transfer` log emitted by the token (exactly 3 topics) that moves a non-zero amount between two different addresses; approvals and other calls that move nothing do not count, and a transaction counts once however many transfers it holds | successful transactions, as before, divided by `SOLANA_TX_DIVIDER` |
| Up to | blocks stamped before the entry's registration request (the first block stamped at or after it is left out) | the run, as before |
| Cap | 50,000 (`REWARD_TOKENS_TX_CAP`) | 50,000, after the divider |
| Floor | none | none |

The formula, pool and 500 PNK cap per entry are unchanged, with no
redistribution in Tokens. The post cuts only EVM counts at the registration
request: a Solana entry still counts its transactions up to the run, as
before. Address Tags and Domains entries keep the all-time count above. Earlier periods keep the count they were paid on
(`REWARD_TOKENS_TRANSFER_COUNT_SINCE`, default `2026-11-01`), so re-running one
reproduces it. `fetch` and `generate` must run with the same setting:
`generate` refuses a period under the rule whose Tokens entries carry no own
count, and own counts for a period before it. November 2026's counts were
computed with scripts
(`files/november generation with new token formula/how-this-was-built/`); the
pipeline reproduces its 63 EVM counts and cutoff blocks exactly.

**How it is counted.** `fetch` (and `prefetch`) runs one HyperSync log query
per chain for all of its Tokens entries at once (the `Transfer` topic, no
join), page after page, each token cut at its own block. That block is found
from HyperSync's block timestamps (no public RPC) and checked:
`timestamp(cutoff - 1) < request time <= timestamp(cutoff)`. A token stops
being scanned when its count reaches the cap: its count is then "at least
50,000" (`Tokens count stopped at cap` in the audit CSV), which the cap makes
exact. `generate` refuses a cap above the point where a fetch stopped; fetch
again with the new cap, and the scan resumes from there.

**Where it shows.** `<runId>_full.csv` gives each Tokens entry's registration
request, its count, whether the scan stopped at the cap and its cutoff block,
next to the all-time `txn count`. `<runId>_generate_tags.json` carries the
count per entry (`tokenTxCount`, `tokenTxCountAtLeast`): the gas file keeps one
count per address, the all-time one. `generate` caps the count, prints how many
entries reached the cap and records the rule in its manifest (`tokensCount`);
the rewards CSV's `Tx count` is the capped count. The fetch manifest's
`enrichment.tokensTransferCount` records the definition, the cap and, per
chain, the range of cutoff blocks, the requests and the log rows.

**Cache.** A count up to a block days in the past never changes, so a finished
count is cached for good (`evm-transfers-<chain>.json` in the tx-count cache)
and never asked again: a prefetch in the month finishes the entries registered
so far, and regenerating or refetching a month costs nothing. An interrupted
scan resumes from its last page. The cache's key is the count's definition, not
the cap, so raising the cap resumes a count where it stopped.

**Provider.** HyperSync, whatever `EVM_TX_PROVIDER` says (no other source is
wired for this count): it needs `ENVIO_API_TOKEN` even with
`EVM_TX_PROVIDER=dune`. Its requests share the other lane's pacing
(`HYPERSYNC_REQUESTS_PER_MINUTE`) and `--max-minutes`. A failed request is
retried, paced, with a fresh client (8 attempts of up to 90 s). The run stops,
writing nothing, on a Tokens entry without its registration request time in
the indexer, an archive that does not reach a request yet or holds it within
its last `HYPERSYNC_REORG_MARGIN_BLOCKS` (200: too recent to count up to for
good; a registered entry's request is days old), or a page that holds anything
it did not ask for.

**Run time.** November 2026's 63 EVM Tokens entries, on 8 chains, took about
22 minutes counted cold on the free tier (2026-12-04): about 135 log requests,
most of them dense pages on Robinhood Chain and Base, plus one to four requests
per cutoff block (fewer once a chain has a few). The count shares the all-time
lane's rate budget (`HYPERSYNC_REQUESTS_PER_MINUTE`), so on a cold fetch the
two add up. Everything counted stays cached: a mid-month `prefetch` does most
of it early, and regenerating or refetching a month costs nothing.

**Known limits.** The count is right only when the registered address itself
emits the ERC-20 `Transfer` of every movement. Check these by hand if one is
submitted (none was by November 2026):

- counted too low: a pure ERC-777, ERC-1155 or ERC-721 contract, or an
  implementation registered in place of its proxy (0); a WETH9-style wrapper or
  a token that mints or burns without the event; a HyperCore-linked token on
  HyperEVM (its HyperCore credits are system transactions, which HyperSync does
  not return);
- counted too high, bounded by the cap: zkSync Era's base token `0x…800A` (fee
  payments and refunds, failed transactions included), Arc's USDC system
  emitter, a Celo fee currency;
- counted 0: a token whose `Transfer` event indexes nothing or its amount too
  (1 or 4 topics). `fetch` warns about an entry counted 0 whose token emitted
  such logs.

No second source checks these counts automatically yet: `verify-counts` does
not cover them. November 2026's counts were spot-checked against public
`eth_getLogs` (4 of 4 matched).

## Quick start (last month)

When `--start` and `--end` are omitted, `fetch` and `filter-check` automatically calculate the previous calendar month. So to generate rewards for the most recent period:

```bash
# Step 1: fetch tags + enrich (auto-calculates last month; ~2–2.5 h from scratch)
yarn start --mode fetch

# Step 2: generate reward allocations from the latest fetch
yarn start --mode generate

# Step 3: check, then send the transactions on-chain (refuses a file or period already paid)
yarn start --mode send --rewards <transactions-file>.json --dry-run
yarn start --mode send --rewards <transactions-file>.json
```

Every `yarn start` first runs the preflight tests (~16 s, see [Testing](#testing))
and stops if one fails.

## Modes

Run all commands from this folder:

```bash
yarn start --mode <fetch|prefetch|filter-check|removals|generate|document|all|send|disbursements|verify-counts> [args]
```

### 1) Fetch

```bash
yarn start --mode fetch [--start YYYY-MM-DD] [--end YYYY-MM-DD]
```

`--start` and `--end` are optional. When omitted they default to the previous calendar month (1st of last month to 1st of current month).

What it does:

- first checks the indexer against Gnosis, and stops when it could leave a
  registered item out (each such item would be unpaid, its share going to the
  others):
  - it must have processed the whole period (`_meta.progressBlock` past the
    period's end): an indexer behind still has the last days' items as
    requested, not registered;
  - every item each registry ever created on-chain (its `NewItem` events, read
    with HyperSync) must be in it, and nothing else;
  - every item must be in the registry's own state: its status and number of
    requests as `getItemInfo` returns them on Gnosis (Multicall3, at the block
    the indexer reached). The indexer reads them from the registry when an
    event comes in and caches the answer, a failed read included (zeros),
    after which an item stays "requested" for good, never selected;
  - every request of an item must be there (indices 0 to n-1), typed as a
    registration or a removal, with a requester, and resolved unless it is
    the item's pending one. The same failed read stores a request under index
    -1, typed "Absent", with no requester, or never writes its resolution,
    while the item's own state can be right again: a removal or registration
    missing from its requests is never paid.
  A problem on an item that an event of its registry names since the period
  started stops the run, unless `exclusions.json` names the item by `itemID`
  with `"scope": "all"` (it is then left out of every payout, to be paid by
  hand); one on an item untouched since
  cannot change the period's payout and is only a warning, so that an old
  glitch does not block every month. Items an event names while the indexer
  is read are not compared; HyperSync or the RPC trailing the indexer by a few
  blocks is waited for. About 80 s for the 25,000 items of the four registries
  (HyperSync's free-tier rate limit included). The indexer is read by id
  (keyset paging), here and in fetch: an item changing between two pages
  cannot shift them and hide another. `INDEXER_CHECK=off` skips this (the
  tests do); `removals` checks the same, with the ATQ registry too
- fetches from Address Tags, Tokens, Domains registries
  - an item the indexer left blank (no `key0`: its one IPFS fetch failed and
    was cached as empty, gtcr-indexer PR #11) has its keys read from its own
    IPFS file, derived as the indexer derives them (`IPFS_READ_GATEWAYS` sets
    the gateways). Until November 2026 such items were skipped: Tokens entries
    in July, September and October 2026 went unpaid. Removals and ATQ read
    them the same way
  - an item is the period's when its latest registration request resolved in
    it, whatever came after: one challenged since (a removal request pending,
    status `ClearingRequested`) is paid, and so is one whose removal was
    rejected after the period. Selecting by the item's
    `latestRequestResolutionTime` alone, as until November 2026, missed both
    (the indexer resets it to 0 on a new request, and moves it to the
    rejection), and paid an item again when a removal of it was rejected
    months after its registration
  - only an item file (`{ columns, values }`) is an answer from a gateway: an
    error page or a gateway's own JSON sends the read to the next gateway
  - nothing registered is dropped silently: an item that still has no address
    (no IPFS file, a file that cannot be read or names none), that has no
    registration request, or whose requester the indexer lost (none, or the
    zero address it stores when its read failed) stops the run, naming it,
    unless `exclusions.json` names it by `itemID` (`"scope": "submissions"` or
    `"all"`), with the reason it is left out. `removals` stops the same way on
    a removal or an ATQ row without a requester (`"scope": "removals"` /
    `"atq"`), and on a `key0` that is not a CAIP-10 address
- drops Domains entries whose chain + address is registered in the Tokens
  registry (an EVM address in any letter case: `0xAbC…` is `0xabc…`)
- applies exclusion filters:
  - chain not configured for rewards
  - Tokens: skip prediction-market outcome tokens (see
    [Prediction-market outcome tokens](#prediction-market-outcome-tokens-not-rewarded))
  - Address Tags: skip EOA (`getCode == 0x`)
  - Address Tags: skip EIP-1167 proxy when implementation has code
  - Address Tags: skip ERC-721 (`supportsInterface(0x80ac58cd)`)
  - Address Tags: skip ERC-20 (`totalSupply()`, `balanceOf()` and
    `allowance()`, the functions every ERC-20 has, all answer; `decimals()`
    and `symbol()` are optional); before November 2026 only a name tag ending
    in "token" was caught
  - Address Tags: skip a contract that answers a function it cannot have (a
    fallback returning data): it answers anything, so neither interface check
    can judge it, and a token or an NFT given such a fallback would pass both.
    Excluded as "answers any call (catch-all)", for a look by hand (none of
    October 2026's 260 entries is one). A revert carrying data (`Error(string)`,
    a custom error), which ethers hands back as the call's result, is no
    answer, and neither is a halted call in reth's wording ("EVM error: …").
    A verdict resting on an empty answer (`0x`, or no code at all) is asked
    again of the chain's other RPCs, as a node that has not synced the
    contract answers that: if any of them sees a contract, a token, an NFT or
    a catch-all, it is one
  - not detected (no rule covers them yet): ERC-1155 contracts, ERC-721s from
    before the standard (CryptoKitties), tokens without `allowance()`, EOAs
    delegated to code (EIP-7702, code `0xef0100…`), Solana wallets, and any
    contract built to dodge these calls: check those by hand
  - Address Tags: skip Solana token mints (an SPL Token or Token-2022 mint
    account, Solana's ERC-20)
  - Solana Address Tags skip the bytecode checks (no EVM code there)
- looks up the Address Tags and Tokens entries (not Domains) on their chain's
  reference explorer and, from the November 2026 period, excludes those with
  dated evidence that they were tagged there before their submission; every
  entry tagged there or whose explorer cannot be read is listed with its
  verdict in `<runId>_explorer_check.csv`, see [Explorer tags](#explorer-tags)
  - the bytecode checks use each chain's `rpc` in `src/utils/chains.ts`: one
    that does not answer `eth_getCode` (3 attempts) stops the run, naming it,
    before any transaction is counted, since an unchecked tag would be
    rewarded; replace that RPC and rerun
- enriches EVM and Solana rows (see [Transaction counts](#transaction-counts)):
  - `txn count`
  - Solana holders (tokens only)
  - from the November 2026 period, each Tokens entry's own count: the
    transactions that moved the token before its registration request (see
    [Tokens: transactions that move the token](#tokens-transactions-that-move-the-token))
- filters out Solana token rows with holders `< 5000`: owners holding a
  non-zero balance. Until November 2026 every open token account counted,
  empty ones too, which passed tokens with 1,100–4,800 real holders on 5,800–24,000
  emptied accounts (29 of them in October 2026). The Dune lane
  (`SOLANA_TX_PROVIDER=dune`) counts holders the same way (Jupiter, then the
  token accounts on-chain), never from Dune's table of every account a mint
  ever had
- stops with an error, writing nothing, if any count is missing: counts drive
  the payout split, so they never default to 0. Rerun to resume.

Files written under `files/`:

- `<runId>_full.csv` (audit output)
- `<runId>_full.json` (same data as JSON)
- `<runId>_generate_input.json` (combined input for `generate`)
- `<runId>_generate_tags.json` (tags file, compatibility)
- `<runId>_generate_gas.json` (tx counts file, compatibility)
- `<runId>_fetch_manifest.json`
- `latest_fetch_manifest.json`

### 1b) Prefetch

```bash
yarn start --mode prefetch [--max-minutes N] [--period YYYY-MM | --start YYYY-MM-DD --end YYYY-MM-DD]
```

Counts the transactions of every tag registered so far in the running month
(by default) into the tx-count cache, exactly as `fetch` would, and writes no
files. The month-end `fetch` then only tops the cached counts up. Each run
resumes where the last one stopped (a sampled address keeps its map and the
windows it had counted); at `--max-minutes` both lanes stop before
their next request with everything counted so far saved, and the run exits 0.
It needs the cache and the free providers (not `TX_COUNT_CACHE=off` or the Dune
providers).

### 2) Filter-check

```bash
yarn start --mode filter-check [--start YYYY-MM-DD] [--end YYYY-MM-DD]
```

`--start` and `--end` are optional (same default as fetch).

What it does:

- runs only exclusion checks (no tx counts, no Solana holders)
- reports exclusions from:
  - chain not configured for rewards
  - tokens appearing in Address Tags registry
  - Tokens: prediction-market outcome tokens (the Detail column names the market)
  - Address Tags: not a contract (`getCode == 0x`)
  - Address Tags: EIP-1167 proxy
  - Address Tags: ERC-721 contract
  - Address Tags: ERC-20 contract
  - Address Tags: answers any call (catch-all)
  - Address Tags: Solana token mint
- writes a standalone CSV report and does not touch fetch manifest files

Files written under `files/`:

- `<runId>_filter_check.csv` (detail rows + summary rows with totals by
  reason; the Detail column holds the evidence, e.g. the prediction market)
- `<runId>_explorer_check.csv` (every entry tagged on its explorer or not
  readable, with the explorer check's verdict and evidence, see
  [Explorer tags](#explorer-tags))

### Explorer tags

Address Tags and Tokens entries already tagged on their chain's reference
explorer (`explorer` in `src/utils/chains.ts`, the program's list) **when they
were submitted** are not rewarded; Domains (CDN) entries are exempt. An
explorer shows a tag as it is today, never when it was added, and tags often
appear after the submission (explorers import token listings in bulk), so
`fetch` and `filter-check` decide each entry on dated evidence, with no key
and no schedule. Nothing is left to do by hand: an entry the check cannot
decide is paid, as the rule pays an entry without dated evidence.

**1. Today's page** (`src/utils/explorer-tags.ts`). An entry with no name tag
there is rewarded, and nothing more is asked about it:

- Etherscan-built explorers (etherscan.io, snowscan.xyz, celoscan.io,
  basescan.org, lineascan.build, polygonscan.com, mega.etherscan.io,
  hyperevmscan.io, arc.etherscan.io, arbiscan.io, optimistic.etherscan.io):
  the address page's public name tag, the one with the tooltip "Public Name
  Tag (viewable by anyone)". Labels and badges ("Token Contract", "DEX", the
  EIP-7702 "Authority") are no tags.
- Blockscout explorers (gnosis.blockscout.com, zksync.blockscout.com,
  robinhoodchain.blockscout.com): the name tags of Blockscout's metadata
  service, which their address pages show.
- A tag the explorer took from Kleros Scout never counts: Etherscan's public
  note "This nametag was submitted by Kleros Curate.", Blockscout's link to the
  Scout item (or every accepted entry would end up excluded).
- arbiscan.io, optimistic.etherscan.io and (since November 2026) celoscan.io
  answer scripts with a Cloudflare challenge, and Solscan has no keyless way:
  those entries are **not read**, and dated below like the tagged ones.

**2. Dating** (`src/utils/tag-dating.ts`). Each entry tagged today, or whose
explorer cannot be read, is dated against the time its registration was
requested (`submissionTime` from the indexer); the first row that applies
decides:

| Evidence (free, public, made outside Kleros) | Verdict |
|---|---|
| A Wayback Machine copy of its address page, taken after the submission, shows no tag | kept |
| A copy taken before the submission shows the tag | **excluded** |
| [eth-labels](https://github.com/dawsbot/eth-labels), a public copy of Etherscan-built explorers' tags kept in git, lists the tag in a copy committed before the submission | **excluded** |
| The token logo the explorer hosts (the token tracker's, its `Last-Modified`) was written after the submission | kept |
| Nothing dated either way: a name tag never archived, a logo written before the submission, Solscan, a tag on Blockscout from another source than Kleros, an archive that does not answer | **paid by default** |

An excluded entry gets the reason `tagged on explorer before submission` in
`<runId>_filter_check.csv`, with its evidence as the detail.
`files/<runId>_explorer_check.csv` (fetch writes it before counting) lists
every entry tagged today or not read with its decision and the evidence: the
archived copy's link, the eth-labels commit, the logo's date, or why there was
none. The excluded entries come first, then those paid by default because a
source did not answer. The run's summary gives the counts.

- **Failures only ever pay.** An exclusion's evidence must stand against what
  the Wayback Machine holds of the page: it excludes only once the archive
  answered, the earliest copy after the submission was read (showing no tag,
  it keeps the entry), and no copy before the submission that could show the
  tag gone was left unread or shows it gone. For an archived tag, that is any
  copy newer than it; for eth-labels, any copy at all, since its rows carry
  no date of their own (its puller keeps a row from whichever scrape first saw
  the tag, sometimes years before the commit). When the index answers that a
  page was never archived, or has no copy before the submission, that is
  checked against the page's earliest copy, asked for in another form, before
  eth-labels excludes it: an answer cut short reads the same as none.
- **An archive that refuses is asked again.** The Wayback Machine at times
  refuses a machine's requests for a few minutes (HTTP 429, "suspected abusive
  bot traffic"), and the run then stops asking it for the round. Once every
  entry has had its turn, the entries the archive or eth-labels left undated
  are dated again after a 4-minute pause, up to 5 more rounds, within the
  archive's 60 minutes for the run, pauses included. On 2026-12-01 a refusal
  left 30 November entries undated (3 of them tagged before their submission
  were paid); dated again on 2026-12-03, all 30 were decided after three
  pauses. An archive that still does not answer, refuses, or runs out of time
  leaves the entry paid by default, saying so (with the rounds it had), and
  the run counts it.
- A logo written before the submission excludes nothing: it dates the
  token's explorer profile, not its name tag, and profiles without a tag
  exist (COMP, TROLL and BabyPepe on etherscan.io show a logo and no tag), so
  a tag added after the submission would pass for an old one.
- A tag an explorer took from an earlier Kleros entry of the address never
  counts: before any exclusion, the Address Tags and Tokens registries are
  read (once per run, any spelling of the address) for a registration that
  could have given the page its tag: for an archived tag, one resolved before
  the copy; for eth-labels, one resolved before its copy, or before a newer
  archived copy showing another tag; for either, when today's page could not
  be read, one resolved any time before the submission (the explorer may have
  put the entry's tag in place since; a tag read today is not Kleros's). One
  found, or a registry that cannot be read, leaves the entry paid by default. The lookup gives up on an indexer page after 2 minutes, and its
  errors keep only the network's code, never the indexer's URL (its key). Tags made by the Address Tag Query registry name no
  address there, so on explorers that cannot be read they are not
  recognised.
- Archived copies are read strictly: the address's own badge, never the
  contract creator's tag that some layouts mark the same way, nor the
  contract's name that the page title shows when it has no tag; a copy the
  archive redirects to another moment's is skipped.
- No dated evidence, no exclusion: this is how the check applies the rule
  (the program's posts say entries must not already be tagged, not how that
  is established). A tag seen only today is not evidence; on Arbiscan or
  Solscan nothing at all can be seen.
- When the Wayback Machine, eth-labels or the registries did not answer, the
  entries they leave undecided are paid by default, and the run says how
  many. A `fetch` run again once they answer may exclude some of them; nothing
  requires it. In October 2026, with the archive refusing this machine, that
  held 15 entries, among them all 6 known to have been tagged before their
  submission that the check could not exclude.
- A submitter protects an entry by archiving its address page on the Wayback
  Machine (web.archive.org/save) when submitting.
- Periods before November 2026 (`EXPLORER_DATING_SINCE`, default
  `2026-11-01`) were paid without the dating: re-running one only lists its
  tagged entries, decision "to review by hand", so it reproduces what was
  paid. Add an entry confirmed tagged before its submission to
  `exclusions.json`, then generate and document again (see
  [Exclusions](#exclusions-fixing-rewards-after-they-were-generated)).

`EXPLORER_CHECK=off` skips all of it: from `EXPLORER_DATING_SINCE` on,
`fetch`, `filter-check` and `all` warn about it at the start and again at the
end, since the rule is then not applied at all. `prefetch` never runs it.
Each Etherscan-built explorer is read at one page per 2 s, all of them side by
side, and Blockscout 50 addresses per request: half a month's entries took
under 2 minutes. The dating downloads eth-labels' file (~12 MB) once (again in
a later round if it could not be read), reads a
tagged token's logo date with one `HEAD` request where no copy or listing
decided it, and asks the Wayback Machine one request at a time: one index
query per entry (its latest 50 copies; for a page with more copies than that
after the submission, two more for the copies on either side of it; one more
where eth-labels would exclude on an empty answer), then an archived page only
where there is one to read, 5 s apart. Its index, and its
pages, are each not asked again in the round when they refuse this machine
(HTTP 429 with no `Retry-After`: its bot block, which can last minutes or
hours and refuse pages while the index answers) or fail for 2 entries in a
row (3 attempts each, waiting 30 s, then 90 s, or as long as it asks).

Once every entry has had its turn, the entries the archive or eth-labels left
undated (it refused, did not answer, answered inconsistently or ran out of
time; eth-labels could not be read) are dated again after a 4-minute pause
(longer if the archive asked, refusing, to be left alone longer, unless the
round is for eth-labels alone), up to 5
more rounds. Each round asks the archive afresh and eth-labels again
if it failed, the entries asked least recently first (an entry skipped gets
its turn in the next round, unless more than two entries a round fail ahead
of it every time); an entry the archive had answered in full, left undated by
eth-labels alone, reuses those answers, and has a round of its own (4
minutes on) when the archive's wait does not fit, its index questions waiting
for the archive. Rounds are decided on what each entry's dating met, not on
its evidence's words. An entry dated gets that round's verdict; one still
undated keeps the verdict where the archive answered most, and says how many
rounds it had (or that none fitted in the archive's time). A round starts only with its pause and
15 s an entry (5 minutes at least; a minute for a round for eth-labels alone)
left of the archive's 60 minutes for the run, pauses included. The entries
still undecided are paid by default. An entry only the
registries left undated is not dated again: their lookup keeps its failure
for the run. A failure that comes back every time costs the pauses (4 minutes
each, or as long as the archive asked when refusing, within its time) and
changes nothing; an index that contradicts itself is asked one more round,
not five. A copy the archive no longer has (HTTP 404, 410) is passed over for
the next one; any other answer for a copy, a 403 included, is the archive
failing.

Token logos are asked one `HEAD` each (again in a later round only if it
failed), and an explorer whose logos fail 3 times in a row is not asked
again in the run. Expect about 10 minutes for a month like October 2026 (~70
tagged or unreadable entries) when the archive answers promptly, about 25
minutes when it refuses for a few minutes, and up to an hour, its time for
the run, when it answers but slowly or asks to be left alone (up to 30
minutes before rounds existed), plus eth-labels' and the logos' requests,
which come on top; on
2026-11-12 an earlier version needed 17 minutes for 8 entries while the
archive slowed this machine down, and the archive then refused it for over a
day after a day of research traffic from it (its notice asks to email
info@archive.org, with the machine's IP, to look into a block).

### 3) Removals + ATQ

```bash
yarn start --mode removals [--start YYYY-MM-DD] [--end YYYY-MM-DD]
```

`--start` and `--end` are optional (same default as fetch).

What it does:

- detects items **removed** within the period (a `ClearingRequested` resolved in range and accepted: the item's last request with the item `Absent`, or followed by a new registration request) across Address Tags, Tokens, Domains
- rewards the **remover** (the requester of the winning removal) with a flat, capped, per-registry amount:
  - `min(REMOVAL_REWARD_POOL_<registry> / removals_in_period, REMOVAL_MAX_PER_REMOVAL_<registry>)`
  - one-pass cap, no recursive redistribution (unlike submissions)
  - no tx-count enrichment and no tx-weighting (removals are not weighted by tx count)
- deduplicates per registry + tagged address + chain (keeps the latest removal)
- also **rewards ATQ** activity for the ATQ registry (`XDAI_REGISTRY_ATQ`), with registrations and removals computed **independently** (each kind has its own pool and cap):
  - registrations: `min(REWARD_POOL_ATQ_SUBMISSIONS / registrations_in_period, MAX_PER_ATQ_SUBMISSION)` — official policy: 60,000 PNK pool, capped at 3,000 PNK per submission
  - removals: `min(REWARD_POOL_ATQ_REMOVALS / removals_in_period, MAX_PER_ATQ_REMOVAL)` — official policy: 6,500 PNK pool, capped at 500 PNK per removal
  - rewards the ATQ requester (submitter for registrations, remover for removals)
  - produces its own send file, so removals and ATQ are disbursed separately from submissions

> ⚠️ **Registrations are read from *current* statuses — run soon after the period ends.**
> Removals are found from the requests themselves: a removal request resolved
> in the period, after which the item left the list (its last request with
> the item `Absent`, or one followed by a new registration request), whatever
> the item's status at run time. Until November 2026 they were found among
> items `Absent` at run time, which missed an item removed in the period and
> submitted again before the run (none ever was). Registrations (submissions
> and ATQ: `Registered` or `ClearingRequested`) still are read at run time: an
> item removed before the run is not paid for its registration. Re-running a
> few days later (e.g. for exclusions) is fine; re-running a months-old period
> is lossy and will not reproduce the original amounts. Also note an ATQ item
> registered **and** removed within the same period only earns the removal
> reward.

Files written under `files/`:

- `<runId>_removals.csv` (detail: submitter, registry, chain, address, removed at, reward)
- `<runId>_removals.json` (full reward data)
- `<runId>_removals_transactions.json` (removals, aggregated per recipient — **compatible with `--mode send`**)
- `<runId>_removals_transactions.csv`
- `<runId>_atq.json` (full ATQ reward data)
- `<runId>_atq_transactions.json` (ATQ, aggregated per recipient — **compatible with `--mode send`**)
- `<runId>_atq_transactions.csv`
- `<runId>_atq_registered.csv`, `<runId>_atq_absent.csv` (reports, now with the `Rewarded` amount filled in)
- `<runId>_removals_manifest.json`, `latest_removals_manifest.json`

Both transaction files are disbursed the same way as submissions:

```bash
yarn start --mode send --rewards <runId>_removals_transactions.json
yarn start --mode send --rewards <runId>_atq_transactions.json
```

### 4) Generate

```bash
yarn start --mode generate
```

By default it reads `files/latest_fetch_manifest.json` and uses that run's:

- `generate_tags`
- `generate_gas`

You can still override explicitly:

```bash
yarn start --mode generate --tags <file>.json --gas <file>.json
```

Its manifest (`latest_generate_manifest.json`) records the period of the fetch
the rewards come from, so that `send` can refuse a second payout of that month.
With explicit files that is the period of the fetch manifest in `files/` naming
the tags file; for a tags file no manifest names, generate warns that the
rewards carry no period, and `send` then asks for it (`--period YYYY-MM`).

Outputs:

- rewards CSV
- transaction JSON
- transaction CSV

### 5) Send

```bash
yarn start --mode send --rewards <file>.json --dry-run   # every check, nothing signed
yarn start --mode send --rewards <file>.json
yarn start --mode disbursements                          # what was sent
yarn start --mode send --rewards <file>.json --dry-run --from <wallet>   # was it paid? no key needed
```

Pays a transactions file in PNK from `WALLET_PRIVATE_KEY` on `TX_NETWORK_ID`
(Gnosis), one transfer at a time, waiting for each receipt. Run it once per
transactions file (submissions, removals and ATQ are separate files).

Every payout is recorded in the **disbursement ledger**, one JSON file per paid
transactions file in `disbursements/` (`DISBURSEMENTS_DIR`). Commit it, like
`exclusions.json`: it is the audit trail of what was paid (transaction hash,
block and nonce of every transfer), and a machine with it refuses to pay the
same file again. `send` refuses, before signing anything:

- a payout already disbursed: same recipients and amounts, for the same kind
  (submissions, removals, ATQ) and period;
- a file paying exactly what another paid file paid, unless both are clearly
  different payouts: other months, or other kinds of one month (capped
  removal and ATQ rewards make identical files recur). A renamed copy has no
  period, so it is refused;
- another file for a period and kind already paid, e.g. one regenerated after
  an exclusion: rewards are pool-based, so it is not a top-up
  (`--allow-repeat-period` if it really is a deliberate extra payout). A file
  of unknown kind (a hand-made name) counts as any kind;
- a new payout whose period is unknown, because no manifest in `files/` names
  the file (hand-made, renamed or copied without it): nothing would tell a
  corrected file, whose amounts all differ, from a second payout of a month
  already paid. `--period YYYY-MM` gives the month it pays, and the checks
  above apply (`--allow-repeat-period` sends it without one). A month given
  that way is your word, not a manifest's: it never makes a file that pays
  exactly what a paid file paid, or transfers already paid, count as another
  month's (the on-chain check below then also reads the last
  `SEND_ONCHAIN_LOOKBACK_DAYS`, in case the month typed is later than the one
  the file pays), and a file whose month contradicts an unfinished payout of
  the same transfers, either one given with `--period`, is refused until that
  payout is finished (unless it is that payout's own file, its month mistyped
  before its manifest turned up: then it is finished as recorded, with a
  warning). A payout is known as disbursed whichever way its month was given,
  and a file already paid under its own name is never paid again. The file is
  found under any spelling of its path (`x.json`, `./x.json`, `files/x.json`);
- a payout whose period has not ended yet, whether a manifest or `--period`
  gives it (e.g. the current month typed for the last one): rewards are paid
  once their period is over;
- transfers that repeat ones this wallet already paid: its PNK transfers since
  the period ended (or the last `SEND_ONCHAIN_LOOKBACK_DAYS`, default 45, when
  the file's period is unknown, or given with `--period` and ending later) are
  read on-chain, and one to the same
  recipient for the same amount counts, unless the ledger shows it paid a
  clearly different payout. That catches a file paid from another machine,
  before the ledger existed, or a corrected copy of a paid file. Nothing is
  recorded until you decide: if those transfers are this file's (it was paid,
  or partly paid, from elsewhere), `--skip-paid-on-chain` records them as paid
  and sends the rest; if they only coincide with it, `--skip-onchain-check`
  skips the check, or `--unrelated-tx <hash>` (repeatable) sets aside just the
  transactions named, keeping the check for every other transfer. A
  transaction paying several transfers (a Disperse batch) is named one
  transfer at a time, `--unrelated-tx <hash>:<recipient>`: named whole, it is
  refused, as it would set aside all of them. The ledger tells a batch's
  payments apart by payout (transaction, recipient and amount). A node that
  refuses `eth_getLogs`, no longer serves the
  blocks back to that date, lacks a block needed to find it, whose latest
  block is older than that date (it lags behind), or whose backends answer an
  older latest block halfway through, makes `send` stop rather than check
  fewer transfers, or older ones: retry, use an RPC that keeps the history
  (`TX_RPC_URL`), or skip the check;
- transfers their recipients already received from **another wallet**: the
  paying wallet changes from month to month, and a payout started, or paid by
  hand, from another account leaves nothing in this wallet's history. So the
  PNK each recipient received since the period ended is read too, from any
  sender, and one of exactly a transfer's amount that the ledger does not hold
  (or holds for a payout this one cannot be told apart from) counts the same
  way. Only a payment named with `--paid-tx <hash>` (or `<hash>:<recipient>`,
  repeatable) is recorded as paid (with the wallet that paid it): a mint or a
  withdrawal of a round amount is not this payout's, so `--skip-paid-on-chain`
  never takes these. `--unrelated-tx` sets one aside, `--skip-onchain-check`
  skips both checks;
- a payout with a transfer handed to a browser wallet by the disburse page
  whose outcome is not known yet (the page settles it, see below);
- a wallet without the PNK or the gas the transfers need, a base fee above
  `SEND_MAX_FEE_GWEI`, an RPC on another chain, a malformed file, or a
  `*_rewards.json` record file passed by mistake;
- a second `send` while one is running, or while another payout on the same
  chain still has transactions in flight from the same account (a payout
  merely left half-paid, or in flight from another account, only gets a
  warning). Records of another chain or token (a testnet trial) never block a
  payout;
- a payout recorded twice, unfinished: started on two machines, its month
  given with `--period` on one and by its manifest on the other, whose ledgers
  were then merged. Check on the explorer which transfers were paid, keep the
  record holding them, and remove the other once none of its transactions can
  still be mined;
- any send at all while a ledger file is unreadable, no longer matches its
  own ids (its transfers, kind or period, or whether that period was given
  with `--period`, changed after it was written, by hand or by a merge), or
  is a copy of another one (a backup, a merge tool's): a resume pays the
  record's transfers, so restore it from git, or remove the copy.

`--dry-run --from <address>` runs the same checks for any wallet without its
key, e.g. to confirm on another machine that a file was already paid (the
September 2026 files are refused that way: all 12 transfers of 2026-10-06 are
found on-chain).

Interrupted runs resume without paying anyone twice: each transfer's
transaction is signed and saved in the ledger **before** it is broadcast, and
the transfer keeps that nonce. Rerunning the same command after a crash, a
Ctrl+C or a timeout finds the transactions that were mined, waits for or
rebroadcasts the very same signed bytes of those that were not (lowest nonce
first), and only then sends the rest. Another machine resumes it the same way
once it has the ledger (commit and pull `disbursements/`), even without the
file's manifest in `files/`. Raising `SEND_MAX_FEE_GWEI` (or
`SEND_MAX_PRIORITY_FEE_GWEI`) replaces a stuck transaction with the same nonce.
Nodes take a replacement only when both fees rise by 10%, so `send` raises
both by at least 12.5%, never above `SEND_MAX_FEE_GWEI`: when that cap is too
low for a replacement, it stops and names the minimum. A node that
refuses a transaction (underpriced) or answers "nonce too low" (a retried
broadcast that was in fact mined) never makes `send` forget it: it checks the
receipt, or stops and says what to do. A reverted transfer (nothing paid) stops
the run and is sent again on the next one. When the nonce of a saved
transaction was used and the node has no receipt for it, `send` looks for it
among the wallet's PNK transfers and records it as paid if it is there (the
balance check does not count its amount, already gone, a second time).
Otherwise the nonce went to some other transaction and `send` stops: check
that transaction on the explorer, then `--forget-unmined` sends the transfer
again with a new nonce, once the wallet's balance is checked again (the other
transaction may have spent it). It only forgets transactions an earlier run
saved, never one the run just broadcast (a lagging node may only not show it
mined yet). It refuses to while a payment of the same amount to the same
recipient that the ledger does not know took the nonce, or was mined since the
payout started (under any nonce): that one may be this transfer, signed
elsewhere (replaced from another machine whose ledger never came back, or
paid by hand after cancelling the stuck one), and sending it again would pay
it twice. If the explorer shows it is, `--skip-paid-on-chain` records it as
this transfer's payment. If a payment under another nonce only coincides with
it, `--forget-unmined --unrelated-tx <hash>` sends the transfer again; the one
that took its nonce is never set aside that way. Payments older than the
payout belong to something else and are never taken for it. A receipt with
neither a status nor logs (a proxy that strips them) counts as no receipt yet,
never as a revert.

Settings (all optional, in `.env`): `TX_RPC_URL` (default: the chain's RPC in
`src/utils/chains.ts`), `SEND_MAX_FEE_GWEI` (2), `SEND_MAX_PRIORITY_FEE_GWEI`
(1), `SEND_GAS_LIMIT` (100000), `SEND_RECEIPT_TIMEOUT_SECONDS` (300),
`SEND_ONCHAIN_LOOKBACK_DAYS` (45), `SEND_COUNTDOWN_SECONDS` (10, a pause before
the first transfer in an interactive terminal).

#### Disbursing from a browser wallet: the disburse page

```bash
yarn start --mode disburse-page   # prints the link to open: http://127.0.0.1:8767/#<this run's key>
```

The same payouts, checks and ledger as `send`, signed by a browser wallet
(Rabby, MetaMask, a hardware wallet through them) instead of a key in `.env`.
Open the link the terminal prints, whole, in the browser that has the wallet.
The page:

1. lists the folders of `files/` whose manifests name transactions files (the
   month's generation, `october generation v3 with merged fixes/combined`,
   …), each with its submissions, removals and ATQ payouts and whether the
   ledger has them paid. Choose a folder and the payouts to pay (all three by
   default, or any of them).
2. **Check**: the wallet's selected account pays (`SEND_FROM` pins one, and
   the page refuses any other); the page switches the wallet to Gnosis and
   makes sure nothing of the account's is pending. Then each payout goes
   through `send`'s own checks as that account (a dry run): everything above
   applies, every refusal in `send`'s own words. A payout refused for any
   reason but being paid already stops the run until it is unticked: paying
   only the rest is a choice. The account must hold the PNK and the gas of
   everything chosen, together. Transfers the check finds already paid
   on-chain (from this wallet or another) are listed in the refusal; the box
   "Transfers the check finds already on-chain" then sets aside the ones that
   only coincide (their hashes, as `--unrelated-tx`), records this wallet's as
   this payout's payments (as `--skip-paid-on-chain`), or records another
   wallet's named one by one (their hashes, as `--paid-tx`); saved at once, a
   payout found paid in full recorded as disbursed. `--skip-onchain-check` is
   left to `send`. A payout started from another account that never sent any
   of it (a request rejected right away) moves to the account paying now;
   never one with a transfer handed to a wallet and marked never sent, as a
   request still open there could pay it.
   Also refused: a folder whose manifests name one file for two payouts (one
   file is one payout), and a payout with transfers `send` signed and did not
   settle (stop the page and finish it with `send`, which rebroadcasts them).
3. **Disburse**, paying with one of:
   - **one Disperse transaction** (the default): every transfer chosen, in
     one transaction, through [Disperse](https://disperse.app)
     (`0xD152f549545093347A162Dce210e7293f1452150`, the same bytes on Gnosis
     and Ethereum; the page checks its code hash before using it). Two
     confirmations: the approval of exactly the total, then the batch
     (`disperseTokenSimple`, which moves each amount from the account to its
     recipient, all or none, leaving nothing approved). One, when Disperse is
     already allowed exactly that much; any other amount it is allowed is set
     to exactly the total first, so that no other batch (a request still open
     in the wallet) could spend anything after this one. An approval whose
     amount is changed in the wallet stops the run: Check again, and approve
     exactly the total. What is read right after the approval is mined is read
     again for a few seconds when it does not show it yet (an RPC answering
     from a node a block behind). The wallet shows the approval's amount and
     spender, then one contract call: the transfers are the list on the page,
     and Disperse can only ever move the account's tokens when the account
     itself calls it.
   - **one transaction per transfer**: a confirmation for each, which the
     wallet (and its device) shows with its recipient and amount.

   Either way, each transaction is simulated first (`eth_call`), and the
   transfers it pays are recorded in the ledger as handed to the wallet
   (status `requested`; a batch's with its size and order) before the wallet
   is asked; the page builds what it hands the wallet from the checked plan
   alone, and checks it against what the server built. The hash the wallet
   answers is recorded at once, and taken for those transfers only once the
   chain shows its transaction is exactly what was asked (from the account, to
   PNK or Disperse, with that calldata, no value). It is then waited for (a
   receipt the node serves late included), and a speed-up in the wallet is
   followed: the replacement pays it. The run stops at a rejection, at
   anything else the account sends meanwhile, and after the current
   transaction when asked to. A batch is settled, and decided on (its hash,
   "never sent"), as one: only its own transaction, or the wallet's
   replacement of it (same calldata), pays it. When other transactions of the
   account paid some of its transfers meanwhile (a request approved late),
   marking the batch as never sent records those as paid by them, and sends
   only the rest anew.

A browser wallet signs and broadcasts in one step, so the signed bytes cannot
be saved first as `send` saves them. Nothing is ever settled but from the
chain: at the next Check, a transfer whose answer was lost (the page closed,
the wallet erring) is found paid (a payment of it since it was handed out) or
still pending (wait), and a cancelled or dropped transaction is found unable
to pay it. What the chain cannot settle is left to you, with what you may do:

- **give its hash**, from the wallet's activity: taken only if the chain shows
  it is exactly the transfer, paying no other transfer of the ledger (with
  another nonce than the transaction it replaces, only once that one can no
  longer be mined);
- **mark it as never sent**: refused while anything of the account's is
  pending, whenever a payment of it was mined since it was handed out, while
  its signed transaction's nonce is still free (a node or the wallet may still
  send it: cancel it in the wallet, or send any transaction from the account
  with that nonce, a 0-value one to itself), and while the wallet's answered
  hash is not mined (or, unknown to the node, while the account has sent
  nothing since). First reject any request for it still open in the wallet:
  approving it later would pay it then.

A payment of exactly the transfer from the account, mined after it was handed
out, is taken for its payment. Every hash a wallet answered is kept on its
transfer, and an answer is only ever taken for the request it answers: its
transactions that never paid it as `forgottenTxs`, and as `strayTxs` a
transaction that is not the transfer, or an answer that came late (for an
earlier request, or after the transfer was settled). Each Check also looks,
over the last 45 days, for a transfer paid through a wallet and then paid
again by the account (same recipient, same amount, unknown to the ledger: a
request approved late, a transaction marked never sent and sent after all):
it is recorded on the transfer (`paidTwiceBy`) and reported once, the excess
to be recovered by hand (a transaction that pays two of the ledger's
transfers again is recorded on each). What may be the payment of a transfer
not settled yet (sent by `send`, or handed to a wallet) is left to that
transfer's own settling first. A wallet that sends a transfer with a later nonce
than the account's next one (other transactions came first) stops the run.
Requests of another account only stop that account's payouts.
`send` refuses a payout with a transfer in that state, and waits for, rather
than rebroadcasts, a transfer a browser wallet sent. A ledger record holding
browser-wallet transfers is `version: 2`, which `send` from before the page
refuses rather than sign those anew.

The page is served on `127.0.0.1` only (`DISBURSE_PAGE_PORT`, default 8767;
the PoH airdrop's page uses 8766, pnk-merkle-drop's 8765), loads nothing from
the internet, answers only requests addressed to this machine by name (no DNS
rebinding), takes API calls only from itself (its origin, and this run's key
in a custom header: the key is the part of the link after `#`, which the
browser never sends to a server, and the page served holds no secret), and
cannot be framed. While it runs it holds the ledger's lock: no `send`
meanwhile. Commit `disbursements/` once done.

### 6) Document (publish to IPFS)

```bash
yarn start --mode document [--period YYYY-MM]
yarn start --mode document --submissions <file>.json --removals <file>.json --period YYYY-MM
```

Borrowing the structure of the Kleros staking-rewards flow (but without any
merkle tree or claim contract — rewards are disbursed directly by `send`), this
merges the submission, removal, and ATQ rewards of a period into one structured
JSON and publishes it so recipients can look their rewards up.

What it does:

- reads the latest `generate` rewards (`latest_generate_manifest.json`) and the
  latest `removals` + ATQ rewards (`latest_removals_manifest.json`) unless
  `--submissions` / `--removals` / `--atq` are given
- merges them per recipient (case-insensitive) into `curate-rewards/v1`:
  `{ period, totals, recipients: { "0x…": { total, submissions[], removals[], atq[] } } }`
- uploads the JSON to IPFS via Filebase when `FILEBASE_TOKEN` is set
  (→ `https://cdn.kleros.link/ipfs/<cid>`); otherwise it just writes it locally
- upserts the period into `curate-rewards-index.json` (newest first)

Outputs are written to `files/` (gitignored): `curate-rewards-<period>.json` and
`curate-rewards-index.json`.

Optional env (`.env`): `FILEBASE_TOKEN`, `IPFS_GATEWAY` (defaults to
`https://cdn.kleros.link/ipfs`).

Notes on publishing:

- **Merge, never overwrite.** `files/` is gitignored, so on a fresh machine
  `curate-rewards-index.json` only contains the periods generated locally.
  When updating a frontend (gtcr `public/data/`, rewards-dashboard
  `src/assets/curate-rewards-index.json`), merge the new period's entry/URL
  into the deployed index — copying the local file wholesale would erase all
  historical months.
- `curate-rewards-index.urls.json` is emitted alongside the rich index: a plain
  array of gateway URLs, the format the rewards dashboard bundles.
- If `FILEBASE_TOKEN` is set and the upload fails, `document` now exits
  non-zero instead of silently writing a `cid: null` index entry. Without a
  token it still writes the local JSON only (dev flow).
- Per-event rewards use floor division of the pool, so a period's totals can
  undershoot the configured pools by a few wei. This is expected: the snapshot
  stays self-consistent because totals are summed from the actual line amounts.
- If `document` fails after writing the local snapshot (e.g. the upload
  errors), the index is NOT updated — the local snapshot and index disagree
  until you re-run `document` for that period, which is safe and idempotent.

## Prediction-market outcome tokens (not rewarded)

Since the October 2026 period, outcome / position tokens of prediction markets
(Seer, Overtime/Thales, Trueo, ...) submitted to the **Tokens** registry are not
rewarded: they are cheap to mint by the hundred (every market spawns one token
per outcome) and were being farmed. `fetch`, `prefetch` and `filter-check` drop
them with the reason `prediction market outcome token`, before the transaction
counts, so the tokens pool is split only among real submissions.

Detection is **purely on-chain** (`src/utils/prediction-market-detection.ts`);
the Website / Name fields are submitter-controlled and are never consulted.
Every EVM token of the period is checked, batched per chain through Multicall3:

- **Generic probe**: the token is a Gnosis `Wrapped1155` ERC-20 wrapper around
  an ERC-1155 ConditionalTokens position (`multiToken()` returns a contract that
  is ERC-1155 and answers `getOutcomeSlotCount`). This catches every protocol
  built on the Gnosis Conditional Tokens Framework (Seer categorical, scalar,
  futarchy and Circles markets, Omen positions, ...) on every chain, without
  knowing the protocol.
- **Protocol probes**: exact matches that also name the market in the log and
  the `Detail` column: Seer market factories (`allMarkets()` → `wrappedOutcome(i)`
  on Gnosis, Ethereum, Base, Optimism), Overtime/Thales position tokens
  (`market()` + manager `isKnownMarket` on Optimism, Arbitrum, Base, Polygon)
  and Trueo YES/NO tokens (Base). The addresses live in
  `PREDICTION_MARKET_REGISTRIES` in that file: add a line there to cover a
  new factory, or a new probe function for a protocol with a different shape.

Reliability rules:

- An RPC failure **aborts the run** after retries (rotating through the chain's
  configured rpc and a few public fallbacks, `FALLBACK_RPCS`): rewards are
  pool-based, so silently keeping an undetected token would underpay everyone
  else. Re-run. Rate limits (HTTP 429) and timeouts rotate to the next rpc;
  only a genuine EVM revert is treated as "not an outcome token". A whole
  Multicall3 batch reverting on one rpc (a broken node, or a token burning the
  batch's gas) is asked again on every other rpc of the chain: any answer is
  used; a revert, out of gas or empty answer there splits the batch as before
  (where more than 5 targets or 10 calls of one batch failing on their own
  stop the run as a broken rpc); and the run aborts when none can tell.
- A token's address is read as the transaction counts read it: trimmed, in
  any letter case (`0X…` too), so an oddly written one is never skipped.
- The filter only applies to periods starting on or after **2026-10-01**, when
  the rule started, so re-running an older month reproduces what was paid.
  `PREDICTION_MARKET_FILTER_SINCE=YYYY-MM-DD` in `.env` moves that date
  (`2000-01-01` applies it to every period).
- Chains without Multicall3 fall back to one `eth_call` per probe (slower).
- `PM_DETECT_DEBUG=1` logs the timing of every Multicall3 batch.
- Removals are unaffected: removing a prediction-market token still earns the
  usual removal reward. Use `exclusions.json` if a specific removal should not.

Not detected (none submitted so far; check such tokens by hand and use
`exclusions.json`): Solana outcome tokens (PNP, DFlow-Kalshi, Jupiter Forecast,
MetaDAO…; the 54 Solana tokens of September 2026 have none as mint authority),
Overtime/Thales positions of markets their manager has expired, Thales ranged
IN/OUT positions, Context Markets on Base, and Polymarket ERC-20 wrappers that
have no `multiToken()`. Seer outcome tokens submitted to **Address Tags** are
not this rule's business either: they are ERC-20s, excluded there as such.

Validated on Aug–Sep 2026 (250/250 Seer tokens detected, 0 false positives on
the other 277 tokens, 28 s), on Jun 2025–Jul 2026 (2,084 tokens, 0 false
positives, 81 s) and on the published September 2026 tags (433 EVM tokens: all
329 of the farmed Seer tokens, nothing else, 26 s). Chains with Seer factories
cost ~10–40 s each (the markets are enumerated on every run); the rest take well
under a second.

## Exclusions: fixing rewards after they were generated

Scenario: the monthly run is done — jsons, csvs, even the IPFS record — and
**then** you find out two of the rewarded tags shouldn't count (e.g. they were
already tagged on the explorer). You do **not** need to refetch anything, and
you must **not** hand-edit the generated jsons:

> ⚠️ Rewards are **pool-based**. Deleting 2 rows from a rewards/transactions
> file leaves everyone else's amounts wrong — the excluded share must be
> **redistributed** by re-running the (purely local, ~1s) pool math.

### The fix, step by step

**1. Record the exclusions** in `exclusions.json` at the repo root (committed,
so every exclusion has an audit trail — copy `exclusions.example.json` to start):

```json
[
  {
    "tagAddress": "0x971Ff919f91fFd1Faa847e1a773e8a547e3eFc82",
    "chain": "43114",
    "registry": "addressTags",
    "scope": "submissions",
    "reason": "already tagged on snowscan, found manually 2026-07-16"
  }
]
```

Matching rules (everything is case-insensitive):

- `tagAddress` — the tagged address; add `chain` (CAIP reference: `"1"`,
  `"8453"`, Solana genesis hash…) and/or `registry`
  (`addressTags|tokens|domains`) to narrow it. Omitted = matches all.
- `itemID` — alternative precise matcher: the Curate item id (bare, or the
  `<itemID>@<registry>` form). **Required** for ATQ entries (ATQ rows have no
  tagged address).
- `scope` — `submissions` | `removals` | `atq` | `all` (default `all`).
  A tag wrongly rewarded as a *submission* usually shouldn't lose its future
  *removal* reward — scope it to `submissions`.
- `reason` — mandatory; printed every time the entry drops a reward.

A malformed file **aborts the run** (money is involved), and an entry that
matches nothing prints a `WARNING` so typos can't silently do nothing.

**2. Recompute the submissions** — offline, seconds, using the inputs the
original fetch already saved (`files/<runId>_generate_tags.json` + `_generate_gas.json`):

```bash
yarn start --mode generate   # uses files/latest_fetch_manifest.json
# or pin the run explicitly:
yarn start --mode generate --tags <runId>_generate_tags.json --gas <runId>_generate_gas.json
```

Look for the log lines:

```
[exclusions] Loaded 1 entrie(s) from exclusions.json
[exclusions] Dropping submissions 0x971F...fC82 (chain 43114) [addressTags] — already tagged on snowscan...
[exclusions] 1 submission(s) excluded, 621 remain.
```

This rewrites the rewards json, the transactions json/csv, and
`latest_generate_manifest.json`. Registry totals stay pool-exact; the excluded
share flows to the remaining submitters.

**3. Only if a *removal* or *ATQ* reward was wrong:** re-run removals (subgraph
only, ~1 min, no tx counts):

```bash
yarn start --mode removals --start YYYY-MM-01 --end YYYY-MM+1-01
```

Exclusions are applied before dedupe, so excluding a bogus latest removal lets
an earlier legitimate removal of the same item count instead. Re-run promptly:
removal detection reads *current* statuses (see the caveat in "Removals +
ATQ"), so re-running a months-old period can miss items whose status has
since changed and shift everyone's pool-based amounts.

**4. Republish the period record** (replaces the period's entry in the index):

```bash
yarn start --mode document --period YYYY-MM
```

Then **merge the refreshed period's entry** (and snapshot, unless on IPFS) into
the frontend's existing index — see "Notes on publishing" above: the local
index only holds locally-generated periods, so copying it wholesale would
erase the historical months.

**5. Verify before sending.** Compare old vs new transactions csv — only the
affected registry's recipients should have moved. Then `--mode send` the new
transactions file. If the old one was already sent, `send` refuses the new one
(same period and kind): see the warning below.

> ⚠️ Do all of this **before** `--mode send`. Amounts redistribute, so if the
> old rewards were already paid on-chain there is no automated diff/claw-back —
> you'd have to compute and settle the differences manually.

The list is applied on **every** future `generate`/`removals` run (including
`--mode all`), so exclusions survive refetches. Point `EXCLUSIONS_FILE` in
`.env` somewhere else to override the default `./exclusions.json`.

## Public rewards page

The read-only page that shows recipients their submission/removal/ATQ rewards
lives in the **gtcr** frontend (`gtcr/public/curate-rewards.html`), served at
`/curate-rewards.html` — the Curate analog of court's `staking-rewards.html`.

This repo only produces the data. To publish a period, **merge the new
period's entry** from `files/curate-rewards-index.json` (and, unless the
snapshot is on IPFS, its `curate-rewards-<period>.json` file) into the gtcr
frontend's existing `public/data/curate-rewards-index.json` — never overwrite
the deployed index wholesale (see "Notes on publishing"). The page loads
`./data/curate-rewards-index.json` by default (override with `?index=<url>`);
when an index entry has an IPFS `url` the snapshot is fetched from
`cdn.kleros.link`, otherwise from `./data/`. The rewards dashboard instead
bundles a plain URL array — append the new snapshot's URL there
(`curate-rewards-index.urls.json` has that shape, regenerated on every
document run; it can go stale if you hand-edit the rich index).

## Full monthly flow

Everything except the on-chain disbursement can run in one command:

```bash
yarn start --mode all --period YYYY-MM
# = fetch -> generate -> removals -> document (in order)
```

`all` deliberately does **not** send. Review the amounts, then disburse
manually (`--dry-run` first; `send` refuses any file or period already paid). Note the run ids differ per step: the submissions transactions file
is named with the **generate** run's timestamp, while the removals and ATQ
files share the **removals** run's timestamp (check
`latest_generate_manifest.json` / `latest_removals_manifest.json` for the
exact filenames):

```bash
yarn start --mode send --rewards <generateRunId>.json                       # pay submissions
yarn start --mode send --rewards <removalsRunId>_removals_transactions.json # pay removals
yarn start --mode send --rewards <removalsRunId>_atq_transactions.json      # pay ATQ
```

Or run each step by hand:

```bash
yarn start --mode fetch        # submissions: tags + enrich
yarn start --mode generate     # submissions: reward allocations
yarn start --mode removals     # removals + ATQ rewards + reports
yarn start --mode document --period YYYY-MM   # publish the combined record to IPFS
```

## Testing

```bash
yarn test         # everything: type check + all tests (~1 min)
yarn test:fast    # the fast tests (~16 s), also run before every `yarn start`
yarn test:slow    # the slow scenarios only
yarn typecheck    # a real type check of src/ and test/
yarn test:coverage   # everything, with line/branch coverage per file (~95% of lines)
node test/run.js test/integration/send.test.ts --grep "dry run"   # some tests
```

`yarn start` runs the fast tests first (`prestart`) and does not run the
command if one fails: the payout math, the outputs and the send safeguards are
checked against the working tree right before they are used.
`SKIP_TESTS=1 yarn start …` skips them (at your own risk; on Windows,
`set SKIP_TESTS=1 && yarn start …` in cmd, `$env:SKIP_TESTS=1; yarn start …`
in PowerShell, which keep it set for every later command in that window:
`set SKIP_TESTS=` or `Remove-Item Env:SKIP_TESTS` turns the tests back on). GitHub Actions runs `yarn test` on every pull request
(`.github/workflows/test.yml`), and again with the clock three years ahead
(`TESTS_CLOCK_SHIFT_DAYS=1100`): a test that only passes near the dates of its
fixtures would one day block every `yarn start`, so it must fail there first. They also run
on Node 18 (the Windows fallback above), which lacks the per-test timeout of
Node 20.11+: a hanging run is stopped after 15 minutes either way
(`TESTS_TIMEOUT_SECONDS`), every test process with it.

The tests use Node's built-in runner and ts-node, no extra dependency, and run
offline: every test process (and every CLI a test starts) preloads
`test/support/hermetic.js`, which blocks network access beyond `127.0.0.1`,
runs in a temporary directory (so `files/`, `exclusions.json` and
`disbursements/` are never the repo's) and replaces the shell's pipeline
settings with the documented ones. The chains, indexer and APIs are local mocks
in `test/support/`: an EVM node with a PNK token (`evm.ts`), Solana RPC URLs
that fail the way real providers do plus Jupiter (`solana.ts`), the Curate
indexer (`subgraph.ts`) and Dune (`dune.ts`).

What is covered:

- `test/unit`: the reward formulas and pool math (caps, redistribution, the
  Solana divider, a pool never overspent), removal and ATQ rewards, exclusions,
  every output file and manifest, the IPFS document and index, the tx-count
  cache and its lock, the ledger, the time budget, and the helpers.
- `test/integration`: fetching tags, removals and ATQ from the indexer; the
  address-tag checks (EOA, EIP-1167, ERC-721, ERC-20, Solana mints); the indexer checks; HyperSync counting (cutoffs,
  cache top-ups, resume, splits, pre-Byzantium Ethereum); the Solana RPC pool,
  holders and enrichment; the Dune lanes; the routines; `send` against the mock
  node (refusals, crashes and resumes at every step, fee replacement, reverts);
  the disburse page (its own script against its server and a stand-in browser
  wallet: a folder paid in one run, in one Disperse transaction or one per
  transfer (Disperse executed by the mock node, its real bytecode served at
  its address), rejections, answers lost or late (for an earlier request
  too), speed-ups and cancels, late receipts, dropped transactions, second
  payments, a transaction that is not the transfer or the batch, one file
  named for two payouts, `send`'s unsettled transfers, the on-chain options,
  the server's guards);
  and the **September 2026 golden test**: `generate` and `document` on that
  period's inputs must reproduce the published payout to the wei
  (`test/fixtures/september-2026/`, change it only when a payout rule changes
  on purpose).
- `test/scenarios` (`*.slow.test.ts`): Solana counts under faulty providers
  (short and empty pages, missing blocks, a moving tip, interrupted samples and
  maps), the `--max-minutes` budget, lock races between processes, the CLI,
  and a whole month offline: `--mode all`, `send` of the three files, every
  attempt to pay again refused.

`yarn start --mode verify-counts` remains the live check of the real providers
(it needs the keys and the network).
