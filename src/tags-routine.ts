import { fetchTags } from "./tag-fetch"
import { EnrichedTag, FetchEnrichmentInfo, FetchManifest, Period, Tag } from "./types"
import { findChainConfig } from "./utils/chains"
import { enrichAllEvmAddresses, EvmEnrichmentResult, getEvmTxProvider } from "./utils/evm-enrichment"
import {
  assertSolanaDuneSettings,
  enrichSolanaTagsBatch,
  getSolanaTxProvider,
  SolanaEnrichmentResult,
} from "./utils/solana-enrichment"
import { getDuneApiKey } from "./utils/dune-client"
import { SOLANA_HOLDER_THRESHOLD } from "./utils/solana-common"
import { loadHypersync, requireEnvioApiToken } from "./utils/hypersync-enrichment"
import { assertSolanaRpcSettings } from "./utils/solana-rpc-enrichment"
import { acquireTxCountCacheLock, txCountCacheDir, txCountCacheEnabled } from "./utils/tx-count-cache"
import { writeFetchOutputs } from "./utils/fetch-output"
import { applyTagFilters, datedUnchecked, explorerCheckSkipped } from "./utils/tag-filters"
import { writeExplorerCheck } from "./utils/filter-check-output"
import { assertIndexerComplete } from "./utils/indexer-checks"
import { ExclusionList, loadExclusions } from "./utils/exclusions"
import conf from "./config"
import { BudgetExceededError, isBudgetExceeded, startTimeBudget } from "./utils/runtime-helpers"
import { countTokenTransfers, TransferCountEntry, TransferCountResult } from "./utils/token-transfer-count"
import { tokensTransferCountApplies, tokensTransferCountSince, tokensTxCap } from "./utils/tokens-count-rule"

// Settings that would only fail once a lookup starts, checked up front so a
// typo does not surface hours later. The December 2026 Tokens count reads
// HyperSync's logs whichever provider counts the rest (EVM_TX_PROVIDER=dune
// included): no other source is wired for it.
const preflight = (hasEvm: boolean, hasSolana: boolean, tokensTransferCount = false): void => {
  if (tokensTransferCount) {
    requireEnvioApiToken()
    loadHypersync()
  }
  if (hasEvm) {
    if (getEvmTxProvider() === "hypersync") {
      requireEnvioApiToken()
      loadHypersync()
    } else {
      getDuneApiKey()
    }
  }
  if (hasSolana) {
    if (getSolanaTxProvider() === "rpc") assertSolanaRpcSettings()
    else assertSolanaDuneSettings()
  }
}

// Errors a lane already printed when they happened (the Tokens Transfer count,
// which runs inside the EVM lane): runBoth only puts them in its summary.
const REPORTED = new WeakSet<Error>()

// Runs both lookups to the end even if one fails, so the other one's progress
// is checkpointed and a rerun only redoes what is missing; then fails loudly.
// A failure is logged as soon as it happens, so the operator can stop early.
const runBoth = async <A, B>(a: () => Promise<A>, b: () => Promise<B>): Promise<[A, B]> => {
  const errors: string[] = []
  let budgetReached = false
  let resultA: A | undefined
  let resultB: B | undefined
  const fail = (label: string, err: unknown) => {
    // --max-minutes ran out: not a failure, the lane stopped at a checkpoint.
    if (isBudgetExceeded(err)) {
      budgetReached = true
      console.log(`[enrich] ${label}: time budget reached, progress saved`)
      return
    }
    const text = `${label}: ${(err as Error)?.message || err}`
    errors.push(text)
    if (err instanceof Error && REPORTED.has(err)) return
    console.error(
      `[enrich] ${text}\n[enrich] The other lookup keeps running so its progress is saved; Ctrl+C stops it (progress is kept either way).`
    )
  }
  await Promise.all([
    a().then(
      (value) => {
        resultA = value
      },
      (err) => fail("EVM", err)
    ),
    b().then(
      (value) => {
        resultB = value
      },
      (err) => fail("Solana", err)
    ),
  ])
  if (errors.length > 0 || resultA === undefined || resultB === undefined) {
    const resume = txCountCacheEnabled()
      ? ` Progress is saved in ${txCountCacheDir()}; rerun the same command to resume.`
      : ""
    if (errors.length === 0 && budgetReached) throw new BudgetExceededError()
    throw new Error(`[enrich] Transaction counts failed, no output was written.${resume}\n  ${errors.join("\n  ")}`)
  }
  return [resultA, resultB]
}

// `period`: the month the tags are paid for, which decides how its Tokens
// entries are counted (the December 2026 rule, utils/tokens-count-rule.ts).
export const enrichTags = async (
  tags: Tag[],
  period: Period
): Promise<{ enrichedTags: EnrichedTag[]; droppedBySolanaHoldersCount: number; enrichment: FetchEnrichmentInfo }> => {
  const output: EnrichedTag[] = []
  let droppedBySolanaHoldersCount = 0
  const startedAt = new Date().toISOString()
  console.log(`Starting enrichment for ${tags.length} tags...`)

  const transferRule = tokensTransferCountApplies(period)
  const evmAddressesByChain: { [chainId: string]: string[] } = {}
  const solanaTags: Tag[] = []
  const transferEntries: TransferCountEntry[] = []
  for (const tag of tags) {
    const chainCfg = findChainConfig(tag.chain)
    if (!chainCfg) continue
    if (chainCfg.namespaceId === "eip155") {
      // Tokens entries keep the all-time count too (the gas file's, one per
      // address): it shows in the audit CSV next to the count they are paid on.
      if (!evmAddressesByChain[tag.chain]) evmAddressesByChain[tag.chain] = []
      evmAddressesByChain[tag.chain].push(tag.tagAddress)
      if (transferRule && tag.registry === "tokens") {
        transferEntries.push({ key: tag.id, chainId: tag.chain, address: tag.tagAddress, submissionTime: tag.submissionTime })
      }
    } else if (chainCfg.namespaceId === "solana") {
      solanaTags.push(tag)
    }
  }
  if (transferRule) {
    console.log(
      `[enrich] Tokens entries are counted the December 2026 way (REWARD_TOKENS_TRANSFER_COUNT_SINCE=` +
        `${tokensTransferCountSince()}): ${transferEntries.length} EVM entr${transferEntries.length === 1 ? "y" : "ies"} ` +
        `by the transactions that moved the token before the registration request, capped at ${tokensTxCap()}`
    )
  }

  // Enrichment drives the payout split, so a lookup failure must stop the run
  // instead of silently paying on zeros.
  preflight(Object.keys(evmAddressesByChain).length > 0, solanaTags.length > 0, transferEntries.length > 0)
  const releaseLock = acquireTxCountCacheLock()
  startTimeBudget()
  let results: [[EvmEnrichmentResult, TransferCountResult | null], SolanaEnrichmentResult]
  try {
    results = await runBoth(
      // Both EVM counts share HyperSync's rate budget (one pacer): started
      // together, the Transfer count's pages fill the main scan's gaps.
      async (): Promise<[EvmEnrichmentResult, TransferCountResult | null]> => {
        if (!transferRule) return [await enrichAllEvmAddresses(evmAddressesByChain), null]
        // Both run to the end (each checkpoints), then the first real error
        // goes to runBoth. The Transfer count fails fast (a rejected token, a
        // lagging archive), so it says so at once, not hours later.
        // Each failure is printed when it happens (so the operator can stop
        // early), and runBoth only puts it in its summary.
        const settle = <T>(label: string, work: Promise<T>) =>
          work.then(
            (value) => ({ value, error: undefined as unknown }),
            (error: unknown) => {
              if (!isBudgetExceeded(error)) {
                console.error(
                  `[enrich] ${label}: ${(error as Error)?.message || error}\n[enrich] The other lookups keep ` +
                    "running so their progress is saved; Ctrl+C stops them (progress is kept either way)."
                )
              }
              return { value: undefined, error }
            }
          )
        const settled = await Promise.all([
          settle("EVM", enrichAllEvmAddresses(evmAddressesByChain)),
          settle("Tokens Transfer count", countTokenTransfers(transferEntries)),
        ])
        const errors = settled.map((s) => s.error).filter((e) => e !== undefined)
        const real = errors.filter((e) => !isBudgetExceeded(e))
        if (real.length > 0) {
          // both failed: neither cause may be lost
          const error = real.length > 1 ? new Error(real.map((e) => (e as Error)?.message || String(e)).join("\n  ")) : real[0]
          if (error instanceof Error) REPORTED.add(error)
          throw error
        }
        if (errors.length > 0) throw errors[0]
        return [settled[0].value as EvmEnrichmentResult, settled[1].value as TransferCountResult]
      },
      () => enrichSolanaTagsBatch(solanaTags)
    )
  } finally {
    releaseLock()
  }
  const [[evm, transfers], solana] = results

  for (let index = 0; index < tags.length; index++) {
    const tag = tags[index]
    const progress = `${index + 1}/${tags.length}`
    const chainCfg = findChainConfig(tag.chain)
    if (!chainCfg) continue
    if (index === 0 || (index + 1) % 10 === 0 || index === tags.length - 1) {
      console.log(
        `[enrich ${progress}] registry=${tag.registry} chain=${chainCfg.id} address=${tag.tagAddress}`
      )
    }

    const chainCaip2 = `${chainCfg.namespaceId}:${chainCfg.id}`
    const base: EnrichedTag = {
      ...tag,
      chainCaip2,
      namespaceId: chainCfg.namespaceId,
      txCount: 0,
    }

    if (chainCfg.namespaceId === "eip155") {
      const addressLower = tag.tagAddress.trim().toLowerCase()
      const hit = (evm.byChain[tag.chain] || {})[addressLower]
      if (!hit) {
        throw new Error(`[enrich] No tx count returned for ${tag.chain}:${tag.tagAddress} (item ${tag.id})`)
      }
      base.txCount = hit.txCount
      if (transferRule && tag.registry === "tokens") {
        const own = transfers ? transfers.byKey[tag.id] : undefined
        if (!own) throw new Error(`[enrich] No Transfer count returned for ${tag.chain}:${tag.tagAddress} (item ${tag.id})`)
        base.tokenTxCount = own.count
        base.tokenTxCountAtLeast = own.atLeast
        base.tokenTxCutoffBlock = own.cutoffBlock
      }
    } else {
      const cacheKey = `${tag.chain}:${tag.registry}:${tag.tagAddress}`
      const hit = solana.byKey[cacheKey]
      if (!hit) {
        throw new Error(`[enrich] No Solana data returned for ${cacheKey} (item ${tag.id})`)
      }
      base.txCount = hit.txCount
      if (tag.registry === "tokens") {
        if (hit.totalHolders === null) {
          throw new Error(`[enrich] No holder count returned for Solana token ${tag.tagAddress} (item ${tag.id})`)
        }
        if (hit.totalHolders < SOLANA_HOLDER_THRESHOLD) {
          droppedBySolanaHoldersCount++
          console.log(
            `[enrich ${progress}] skipped=${base.tagAddress} reason=solana holders ${hit.totalHolders} < ${SOLANA_HOLDER_THRESHOLD}`
          )
          continue
        }
        // Solana keeps its count; generate divides it, then caps it.
        if (transferRule) {
          base.tokenTxCount = hit.txCount
          base.tokenTxCountAtLeast = false
        }
      }
    }
    output.push(base)
  }

  return {
    enrichedTags: output,
    droppedBySolanaHoldersCount,
    enrichment: {
      startedAt,
      finishedAt: new Date().toISOString(),
      evm: evm.provenance,
      ...(transfers ? { tokensTransferCount: transfers.provenance } : {}),
      solana: solana.provenance,
    },
  }
}

// `sharedExclusions`: the run's list (`all`), so that entries fetch uses count
// as matched in the run's unmatched-entry check.
export const tagsRoutine = async (period: Period, sharedExclusions?: ExclusionList): Promise<FetchManifest> => {
  console.log("Period:", period)
  preflight(true, true, tokensTransferCountApplies(period)) // before the slow fetch + filter steps
  const exclusions = sharedExclusions ?? loadExclusions()
  await assertIndexerComplete(period, [conf.XDAI_REGISTRY_ADDRESS_TAGS, conf.XDAI_REGISTRY_TOKENS, conf.XDAI_REGISTRY_DOMAINS], undefined, exclusions)
  const tags = await fetchTags(period, exclusions)
  console.log("Fetched tags:", tags.length)

  const { passed: filteredTags, excluded, explorerReview } = await applyTagFilters(tags, { period })
  for (const { tag, reason, detail } of excluded) {
    console.log(`[filter] Excluded (${reason}):`, tag.tagAddress, `| chain: ${tag.chain}` + (detail ? ` | ${detail}` : ""))
  }
  console.log("Tags after fetch filtering:", filteredTags.length)
  // Written now, not after the counts: those take hours, and the review is
  // what can be worked on meanwhile (confirmed ones go to exclusions.json).
  // Named with the fetch's runId, like the rest of its outputs.
  const runId = String(new Date().getTime())
  const explorerFile = await writeExplorerCheck(runId, explorerReview)
  const tagged = explorerReview.filter((r) => r.status === "tagged").length
  const dated = explorerReview.some((r) => r.decision !== undefined)
  const decided = (decision: string): number => explorerReview.filter((r) => r.decision === decision).length
  const unchecked = explorerReview.filter(datedUnchecked).length
  if (explorerFile && dated) {
    // the dated check decided every entry: nothing is left to check by hand
    console.log(
      `[filter] Explorer check: ${conf.FILES_DIR}/${explorerFile} lists each entry tagged on its explorer or not readable, ` +
        `with its verdict and evidence: ${decided("excluded")} excluded, ${decided("paid by default")} paid without dated evidence` +
        (unchecked > 0 ? ` (${unchecked} of them because the Wayback Machine, eth-labels or the registries did not answer)` : "") +
        ' (README "Explorer tags")'
    )
  } else if (explorerFile) {
    console.log(
      `[filter] Explorer check to review: ${conf.FILES_DIR}/${explorerFile}. Add the entries already tagged before ` +
        "their submission to exclusions.json, then run generate and document again (README \"Explorer tags\")"
    )
  }

  const { enrichedTags, droppedBySolanaHoldersCount, enrichment } = await enrichTags(filteredTags, period)
  const manifest = await writeFetchOutputs(
    runId,
    enrichedTags,
    droppedBySolanaHoldersCount,
    period,
    {
      excludedCount: excluded.length,
      enrichment,
      ...(explorerFile
        ? {
            explorerCheck: {
              file: explorerFile,
              tagged,
              notRead: explorerReview.length - tagged,
              ...(dated
                ? {
                    excluded: decided("excluded"),
                    paidByDefault: decided("paid by default"),
                    unchecked,
                  }
                : {}),
            },
          }
        : {}),
    }
  )

  console.log("Fetch completed:", manifest)
  const skipped = explorerCheckSkipped(period)
  if (skipped) console.warn(`[fetch] WARNING: ${skipped}`)
  return manifest
}

// Counts the tx of the tags registered so far in `period` into the cache and
// writes no payout files. Optional: a cold month-end fetch takes ~2.5 h
// (September 2026, Solana sampled above SOLANA_EXACT_BELOW), but counts are
// cached and only ever topped up, so a prefetch earlier in the month shortens
// it, and with SOLANA_COUNT_MODE=exact (~32 h of Solana paging for September)
// it is what makes exact counts practical. Each run resumes where the last one
// stopped.
export const prefetchRoutine = async (period: Period): Promise<{ complete: boolean }> => {
  if (!txCountCacheEnabled()) {
    throw new Error("[prefetch] needs the tx-count cache (TX_COUNT_CACHE is off)")
  }
  if (getEvmTxProvider() === "dune" || getSolanaTxProvider() === "dune") {
    throw new Error("[prefetch] the Dune providers keep no cache; prefetch only works with hypersync and rpc")
  }
  console.log("Prefetch period:", period)
  preflight(true, true, tokensTransferCountApplies(period))
  const tags = await fetchTags(period)
  // no explorer check: prefetch only counts transactions, fetch decides
  const { passed } = await applyTagFilters(tags, { period, skipExplorerCheck: true })
  console.log(`Prefetching tx counts for ${passed.length} tag(s) registered so far`)
  try {
    const { enrichedTags } = await enrichTags(passed, period)
    console.log(`Prefetch complete: ${enrichedTags.length} tag(s) counted up to now; the month-end fetch only tops up.`)
    return { complete: true }
  } catch (err) {
    if (!isBudgetExceeded(err)) throw err
    console.log(`Prefetch paused at the time budget. Progress is saved in ${txCountCacheDir()}; run prefetch again to continue.`)
    return { complete: false }
  }
}
