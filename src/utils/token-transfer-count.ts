import type { HypersyncClient, Query } from "@envio-dev/hypersync-client"
import { utils } from "ethers"
import { getHypersyncHeight, hypersyncUrl, loadHypersync, paceHypersync, requireEnvioApiToken } from "./hypersync-enrichment"
import { checkDeadline, envInt, errorMessage as message, forEachConcurrent, isBudgetExceeded, sleep } from "./runtime-helpers"
import { tokensTransferCountSince, tokensTxCap } from "./tokens-count-rule"
import { readCacheFile, ThrottledWriter, txCountCacheDir, txCountCacheEnabled } from "./tx-count-cache"

// The Kleros Token Registry count of the December 2026 Scout incentives post,
// applied from the November 2026 period (utils/tokens-count-rule.ts): only
// transactions that move the token count toward its reward, up to its
// registration request, capped.
//
// For an EVM Tokens entry: the number of distinct transactions, in blocks
// stamped before the entry's registration request, holding at least one
// ERC-20 Transfer log emitted by the token with a non-zero amount between two
// different addresses. Approvals and other calls that move no tokens leave no
// such log, so they no longer count. Address Tags and Domains entries keep the
// all-time count of transactions sent to them (utils/hypersync-enrichment.ts),
// and so does every Tokens entry of an earlier period.
//
// The count comes from HyperSync log queries, one page at a time per chain for
// all of its tokens, each token cut at its own block: the first block stamped
// at or after its registration request, found from HyperSync's block
// timestamps (no public RPC). A token stops being scanned once its count
// reaches the cap, which `generate` then applies (REWARD_TOKENS_TX_CAP): its
// count is "at least the cap", which the cap makes exact. A count up to a
// block days in the past never changes, so it is cached for good
// (evm-transfers-<chain>.json in the tx-count cache, next to the other lane's
// files), and an interrupted scan resumes where it stopped.

// ERC-20's (and ERC-721's) Transfer event, 0xddf252ad…
export const TRANSFER_TOPIC = utils.id("Transfer(address,address,uint256)")

// Part of every chain's cache key: changing it discards the cached counts.
// The cap is not in it, so raising the cap resumes a count where it stopped.
export const TOKENS_TRANSFER_DEFINITION =
  "distinct transactions holding at least one ERC-20 Transfer log (topic0 Transfer, exactly 3 topics) emitted by " +
  "the token, with a non-zero amount and a sender different from the recipient, in blocks stamped before the " +
  "registration request (the first block stamped at or after it is excluded)"

const CACHE_VERSION = 1
const JOIN_NOTHING = 2 // JoinMode.JoinNothing: only the matching logs
// Logs per request: a soft cap on the server's side (it ends a page at a block
// boundary past it); the free tier limits requests, not rows.
const MAX_LOGS_PER_REQUEST = 100000
const ADDRESSES_PER_QUERY = 500
const MAX_CUTOFF_STEPS = 60
// Blocks each side of a guess: a page of block timestamps holds about 5,000
// blocks (5,038 on Base, 2026-12-04), and a wider window comes back from its
// bottom only, never reaching the guess.
const MAX_HALF_WINDOW = 2000
// Each request: one attempt of the client (no retries of its own, so nothing
// runs behind the loop's back), a guard against a connection that never
// answers, then a fresh client and a paced retry (what got the November 2026
// scan through HyperSync's stalls).
const REQUEST_ATTEMPTS = 8
const REQUEST_TIMEOUT_MS = 90000
const REQUEST_GUARD_MS = 110000

export interface ScanLog {
  blockNumber?: number
  transactionHash?: string
  address?: string
  data?: string
  topics: Array<string | null | undefined>
}

export interface BlockTime {
  number?: number
  timestamp?: number
}

// Test seams: a page of Transfer logs, a page of block timestamps, the
// archive's height.
export type LogScanFn = (chainId: string, query: Query) => Promise<{ nextBlock: number; logs: ScanLog[] }>
export type BlockTimesFn = (chainId: string, fromBlock: number, toBlock: number) => Promise<{ nextBlock: number; blocks: BlockTime[] }>

export interface TransferCountEntry {
  key: string // the caller's id for the entry
  chainId: string
  address: string
  submissionTime?: number // the registration request (unix s)
}

export interface TransferCount {
  count: number
  atLeast: boolean // the scan stopped at the cap: the count is at least this
  cutoffBlock: number // exclusive: blocks below it are counted
}

export interface TransferChainReport {
  chainId: string
  entries: number
  cutoffBlocks: { min: number; max: number } | null
  scannedEntries: number
  atCap: number
  requests: number
  cutoffRequests: number
  logRows: number
  archiveHeight: number | null
  elapsedMs: number
}

export interface TokensTransferCountInfo {
  since: string
  definition: string
  cap: number
  provider: string
  cutoffs: string
  solana: string
  cacheDir?: string
  chains: TransferChainReport[]
}

export interface TransferCountResult {
  byKey: { [key: string]: TransferCount }
  provenance: TokensTransferCountInfo
}

export interface TransferCountOptions {
  cap?: number
  // Read/write the cache. Default: on unless TX_COUNT_CACHE=off.
  persist?: boolean
  concurrency?: number
  scanLogs?: LogScanFn
  blockTimes?: BlockTimesFn
  getHeight?: (chainId: string) => Promise<number>
}

interface EntryState {
  address: string
  cutoff: number // exclusive
  nextBlock: number // next block to scan; the count covers [0, nextBlock)
  complete: boolean // counted up to the cutoff
  count: number
  // what the scan saw, for the audit: Transfer logs (3 topics), those with a
  // zero amount, those to their own sender, logs with another topic count
  // (ERC-721's 4), transactions with any Transfer log
  events: number
  zeroEvents: number
  selfEvents: number
  otherTopicLogs: number
  rawTx: number
  firstBlock: number | null
  lastBlock: number | null
  updatedAt: string
}

interface ChainCache {
  version: number
  definition: string
  chainId: string
  cutoffs: { [submissionTime: string]: number }
  entries: { [stateKey: string]: EntryState }
}

const isAddress = (address: string): boolean => /^0x[0-9a-f]{40}$/.test(address)
const stateKey = (address: string, cutoff: number): string => `${address}@${cutoff}`
const cacheFileName = (chainId: string): string => `evm-transfers-${chainId}.json`
const ZERO_DATA = /^0x0*$/i

const freshState = (chainId: string): ChainCache => ({
  version: CACHE_VERSION,
  definition: TOKENS_TRANSFER_DEFINITION,
  chainId,
  cutoffs: {},
  entries: {},
})

const newEntryState = (address: string, cutoff: number): EntryState => ({
  address,
  cutoff,
  nextBlock: 0,
  complete: cutoff <= 0,
  count: 0,
  events: 0,
  zeroEvents: 0,
  selfEvents: 0,
  otherTopicLogs: 0,
  rawTx: 0,
  firstBlock: null,
  lastBlock: null,
  updatedAt: new Date().toISOString(),
})

// Counts one page, [from, next), into the states it was asked for. Every log
// is checked before any is counted: a page that fails halfway must leave no
// part of itself in the counts (a later checkpoint would save it, and the
// rerun would count that page again). Within a page, a token's logs are
// taken block by block, so the count can stop at the cap at a block boundary
// and resume from the next block.
export const applyTransferPage = (
  chainId: string,
  states: EntryState[],
  logs: ScanLog[],
  from: number,
  next: number,
  cap: number
): void => {
  const wanted = new Set(states.map((s) => s.address))
  const byAddress = new Map<string, Map<number, ScanLog[]>>()
  for (const log of logs) {
    const address = String(log.address || "").toLowerCase()
    if (!wanted.has(address)) {
      throw new Error(`[transfers] chain ${chainId}: unexpected log address "${log.address}" in the response`)
    }
    const block = Number(log.blockNumber)
    if (!Number.isSafeInteger(block) || block < from || block >= next) {
      throw new Error(`[transfers] chain ${chainId}: log in block ${log.blockNumber}, outside the page ${from}..${next - 1}`)
    }
    if (!log.transactionHash) throw new Error(`[transfers] chain ${chainId}: a log without its transaction hash`)
    if (!Array.isArray(log.topics)) throw new Error(`[transfers] chain ${chainId}: a log without topics`)
    let blocks = byAddress.get(address)
    if (!blocks) byAddress.set(address, (blocks = new Map()))
    let list = blocks.get(block)
    if (!list) blocks.set(block, (list = []))
    list.push(log)
  }
  const now = new Date().toISOString()
  for (const state of states) {
    const blocks = byAddress.get(state.address)
    let stopped = false
    if (blocks) {
      for (const block of Array.from(blocks.keys()).sort((a, b) => a - b)) {
        if (block < state.nextBlock) continue // counted on an earlier page (never: the page starts at nextBlock)
        if (block >= state.cutoff) break
        const any = new Set<string>()
        const counted = new Set<string>()
        for (const log of blocks.get(block) as ScanLog[]) {
          const topics = log.topics
          // An ERC-20 Transfer has exactly three topics (ERC-721's has four).
          if (!topics[1] || !topics[2] || topics[3]) {
            state.otherTopicLogs++
            continue
          }
          state.events++
          const hash = String(log.transactionHash).toLowerCase()
          any.add(hash)
          const zero = !log.data || ZERO_DATA.test(log.data)
          const self = String(topics[1]).toLowerCase() === String(topics[2]).toLowerCase()
          if (zero) state.zeroEvents++
          if (self) state.selfEvents++
          if (!zero && !self) counted.add(hash)
        }
        state.rawTx += any.size
        state.count += counted.size
        if (any.size > 0) {
          if (state.firstBlock === null) state.firstBlock = block
          state.lastBlock = block
        }
        if (state.count >= cap) {
          state.nextBlock = block + 1
          stopped = true
          break
        }
      }
    }
    if (!stopped) state.nextBlock = Math.max(state.nextBlock, Math.min(next, state.cutoff))
    if (state.nextBlock >= state.cutoff) state.complete = true
    state.updatedAt = now
  }
}

// The first block stamped at or after `time` on a chain, from block
// timestamps: an interpolation search over windows of blocks, one request
// each. A sample of every window is kept, so the chain's later entries
// (usually within the same month) start from a narrow bracket and take one
// request, or none when an earlier window already holds their answer.
export class BlockClock {
  private points = new Map<number, number>() // block -> timestamp (a sample)
  private window: Array<[number, number]> = [] // the last window, every block
  private head: [number, number] | null = null
  requests = 0

  constructor(
    readonly chainId: string,
    private readonly blockTimes: BlockTimesFn,
    private readonly height: number
  ) {}

  private async load(from: number, to: number): Promise<void> {
    checkDeadline()
    this.requests++
    const res = await this.blockTimes(this.chainId, from, to)
    if (!(res.nextBlock > from)) {
      throw new Error(
        `[transfers] chain ${this.chainId}: HyperSync serves no block from ${from} yet; its node is probably lagging. ` +
          "Retry in a few minutes."
      )
    }
    if (res.nextBlock > to) {
      throw new Error(`[transfers] chain ${this.chainId}: block timestamps for ${from}..${to - 1} came back up to ${res.nextBlock}`)
    }
    const window: Array<[number, number]> = []
    for (const block of res.blocks) {
      const number = Number(block.number)
      const time = Number(block.timestamp)
      if (!Number.isSafeInteger(number) || number < from || number >= res.nextBlock || !Number.isFinite(time)) {
        throw new Error(`[transfers] chain ${this.chainId}: unexpected block ${block.number} (timestamp ${block.timestamp}) for ${from}..${res.nextBlock - 1}`)
      }
      window.push([number, time])
    }
    window.sort((a, b) => a[0] - b[0])
    this.window = window
    const step = Math.max(1, Math.ceil(window.length / 256))
    window.forEach((point, i) => {
      if (i % step === 0 || i === window.length - 1) this.points.set(point[0], point[1])
    })
  }

  // The latest known block stamped before `time` and the earliest at or after it.
  private bracket(time: number): { lo?: [number, number]; hi?: [number, number] } {
    let lo: [number, number] | undefined
    let hi: [number, number] | undefined
    const consider = (b: number, t: number) => {
      if (t < time) {
        if (!lo || b > lo[0]) lo = [b, t]
      } else if (!hi || b < hi[0]) {
        hi = [b, t]
      }
    }
    this.points.forEach((t, b) => consider(b, t))
    for (const [b, t] of this.window) consider(b, t)
    return { lo, hi }
  }

  async firstAtOrAfter(time: number): Promise<number> {
    if (!this.head) {
      // The head is the newest block the archive serves: its query nodes can
      // be a few blocks behind the height it reports.
      await this.load(Math.max(0, this.height - 1000), this.height + 1)
      const newest = this.window[this.window.length - 1]
      if (!newest) {
        throw new Error(
          `[transfers] chain ${this.chainId}: HyperSync serves no block below its height ${this.height} yet; ` +
            "its node is probably lagging. Retry in a few minutes."
        )
      }
      this.head = newest
    }
    const head = this.head
    if (head[1] < time) {
      throw new Error(
        `[transfers] chain ${this.chainId}: HyperSync's archive (block ${head[0]}, stamped ` +
          `${new Date(head[1] * 1000).toISOString()}) does not reach ${new Date(time * 1000).toISOString()} yet. Retry later.`
      )
    }
    let seconds = 1800 // half-width of the first window, widened after a miss
    let reach = 0 // how far below the bracket's top the last search without a lower end went
    for (let step = 0; step < MAX_CUTOFF_STEPS; step++) {
      const { lo, hi } = this.bracket(time)
      if (!hi) throw new Error(`[transfers] internal error: chain ${this.chainId} lost its head block`)
      if (lo && lo[0] >= hi[0]) {
        throw new Error(
          `[transfers] chain ${this.chainId}: block timestamps go backwards (block ${lo[0]} at ${lo[1]}, block ${hi[0]} at ${hi[1]})`
        )
      }
      if (lo && hi[0] === lo[0] + 1) return hi[0]
      const lower = lo ? lo[0] + 1 : 0
      const upper = hi[0] // exclusive
      if (upper <= lower) return upper // stamped before the chain's first block: nothing to count
      // Seconds per block: between the bracket's ends, or, with nothing known
      // before `time` yet, from the head down to the bracket's top.
      let rate: number
      let estimate: number
      if (lo) {
        rate = (hi[1] - lo[1]) / (hi[0] - lo[0])
        estimate =
          step % 3 === 2
            ? Math.floor((lower + upper) / 2) // a halving now and then: chains whose block times vary defeat interpolation alone
            : lo[0] + Math.round((time - lo[1]) / Math.max(rate, 0.001))
      } else {
        rate = hi[0] < head[0] && head[1] > hi[1] ? (head[1] - hi[1]) / (head[0] - hi[0]) : 0.001
        // reach at least twice as far as last time: a guess that keeps falling short still gets there
        reach = Math.max(Math.ceil((hi[1] - time) / Math.max(rate, 0.001)), 2 * reach, 1)
        estimate = hi[0] - reach
      }
      // A guess is off by more the further it reaches (block times drift), so
      // the window grows with the distance guessed across. A window wider than
      // HyperSync answers in one page would come back from its bottom only, far
      // from the guess: keep it to what a page holds.
      const distance = lo ? upper - lower : hi[0] - estimate
      const half = Math.min(
        MAX_HALF_WINDOW,
        Math.max(16, Math.ceil(seconds / Math.max(rate, 0.001)), Math.ceil(distance / 50))
      )
      const from = Math.min(Math.max(estimate - half, lower), upper - 1)
      const to = Math.min(Math.max(estimate + half, from + 1), upper)
      await this.load(from, to)
      seconds *= 4
    }
    throw new Error(`[transfers] chain ${this.chainId}: no block found for ${time} after ${MAX_CUTOFF_STEPS} windows`)
  }
}

// Production seams: HyperSync's own client, one per chain, renewed after a
// failure, each request paced with the other lane's (one rate budget per
// token) and guarded against a connection that never answers.
class TransferScanner {
  private clients: { [chainId: string]: HypersyncClient } = {}

  constructor(private readonly apiToken: string) {}

  private client(chainId: string): HypersyncClient {
    if (!this.clients[chainId]) {
      const hs = loadHypersync()
      this.clients[chainId] = new hs.HypersyncClient({
        url: hypersyncUrl(chainId),
        apiToken: this.apiToken,
        httpReqTimeoutMillis: REQUEST_TIMEOUT_MS,
        maxNumRetries: 0,
      })
    }
    return this.clients[chainId]
  }

  private async get(chainId: string, query: Query) {
    for (let attempt = 1; ; attempt++) {
      await paceHypersync()
      checkDeadline() // the pacing wait can outlast --max-minutes
      let timer: NodeJS.Timeout | undefined
      let abandoned = false
      try {
        const guard = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abandoned = true
            reject(new Error(`no answer within ${REQUEST_GUARD_MS / 1000} s`))
          }, REQUEST_GUARD_MS)
        })
        return await Promise.race([this.client(chainId).get(query), guard])
      } catch (err) {
        // The client cannot cancel a request: one left behind may still count
        // against the token's rate budget, so it keeps its slot in the pacing.
        if (abandoned) await paceHypersync()
        const text = message(err)
        if (/\b(401|403)\b/.test(text)) {
          throw new Error(
            `[transfers] ENVIO_API_TOKEN was rejected (${text.slice(0, 300)}). ` +
              "Create a free token at https://envio.dev/app/api-tokens; a new token can take a few minutes to activate."
          )
        }
        if (attempt >= REQUEST_ATTEMPTS) throw err
        delete this.clients[chainId]
        const wait = Math.min(60000, 5000 * attempt)
        console.warn(`[transfers] chain ${chainId}: request failed (attempt ${attempt}), retrying in ${wait / 1000} s: ${text.slice(0, 200)}`)
        await sleep(wait)
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }

  scanLogs: LogScanFn = async (chainId, query) => {
    const res = await this.get(chainId, query)
    return { nextBlock: res.nextBlock, logs: res.data.logs }
  }

  blockTimes: BlockTimesFn = async (chainId, fromBlock, toBlock) => {
    const res = await this.get(chainId, {
      fromBlock,
      toBlock,
      includeAllBlocks: true,
      fieldSelection: { block: ["Number", "Timestamp"] },
      joinMode: JOIN_NOTHING,
    } as Query)
    return { nextBlock: res.nextBlock, blocks: res.data.blocks }
  }
}

const logQuery = (addresses: string[], fromBlock: number, toBlock: number): Query =>
  ({
    fromBlock,
    toBlock,
    logs: [{ address: addresses, topics: [[TRANSFER_TOPIC]] }],
    fieldSelection: { log: ["BlockNumber", "TransactionHash", "Address", "Topic1", "Topic2", "Topic3", "Data"] },
    joinMode: JOIN_NOTHING,
    maxNumLogs: MAX_LOGS_PER_REQUEST,
  } as Query)

interface ChainRun {
  chainId: string
  state: ChainCache
  entries: Array<{ entry: TransferCountEntry; address: string; valid: boolean }>
  report: TransferChainReport
}

export const countTokenTransfers = async (
  entries: TransferCountEntry[],
  opts: TransferCountOptions = {}
): Promise<TransferCountResult> => {
  const cap = opts.cap === undefined ? tokensTxCap() : opts.cap
  if (!Number.isSafeInteger(cap) || cap < 1) throw new Error(`[transfers] invalid cap ${cap}`)
  const persist = opts.persist === undefined ? txCountCacheEnabled() : opts.persist
  const concurrency = opts.concurrency || envInt("HYPERSYNC_CONCURRENCY", 3) || 3
  const getHeight = opts.getHeight || getHypersyncHeight
  let scanner: TransferScanner | null = null
  const production = (): TransferScanner => {
    if (!scanner) scanner = new TransferScanner(requireEnvioApiToken())
    return scanner
  }
  const scanLogs: LogScanFn = opts.scanLogs || ((chainId, query) => production().scanLogs(chainId, query))
  const blockTimes: BlockTimesFn = opts.blockTimes || ((chainId, from, to) => production().blockTimes(chainId, from, to))

  // A count needs the registration request's time: without it the entry
  // cannot be cut, and paying it on another count would be a guess.
  for (const entry of entries) {
    const time = Number(entry.submissionTime)
    if (!Number.isSafeInteger(time) || time <= 0) {
      throw new Error(
        `[transfers] Tokens entry ${entry.key} (chain ${entry.chainId}, ${entry.address}) has no registration request time ` +
          "in the indexer: its December 2026 count cannot be cut. Stop and check the indexer."
      )
    }
  }

  const runs: ChainRun[] = []
  for (const chainId of Array.from(new Set(entries.map((e) => e.chainId)))) {
    let state = freshState(chainId)
    if (persist) {
      const loaded = readCacheFile<ChainCache>(cacheFileName(chainId))
      if (loaded && loaded.version === CACHE_VERSION && loaded.definition === TOKENS_TRANSFER_DEFINITION && loaded.chainId === chainId) {
        state = { ...loaded, cutoffs: loaded.cutoffs || {}, entries: loaded.entries || {} }
      } else if (loaded) {
        console.warn(`[transfers] chain ${chainId}: ignoring a cache written with another format or definition`)
      }
    }
    const chainEntries = entries
      .filter((e) => e.chainId === chainId)
      .map((entry) => {
        const address = String(entry.address || "").trim().toLowerCase()
        return { entry, address, valid: isAddress(address) }
      })
    for (const { entry, valid } of chainEntries) {
      if (!valid) console.warn(`[transfers] chain ${chainId}: invalid address "${entry.address}" (${entry.key}) counts 0`)
    }
    runs.push({
      chainId,
      state,
      entries: chainEntries,
      report: {
        chainId,
        entries: chainEntries.length,
        cutoffBlocks: null,
        scannedEntries: 0,
        atCap: 0,
        requests: 0,
        cutoffRequests: 0,
        logRows: 0,
        archiveHeight: null,
        elapsedMs: 0,
      },
    })
  }

  const writer = new ThrottledWriter(2000)
  const save = (run: ChainRun) => {
    if (persist) writer.write(run.chainId, cacheFileName(run.chainId), () => run.state)
  }

  const countChain = async (run: ChainRun): Promise<void> => {
    const started = Date.now()
    const { chainId, state, report } = run
    // 1) Each entry's cutoff, from the cache or the chain's block timestamps.
    const times = Array.from(
      new Set(run.entries.filter((e) => e.valid).map((e) => Number(e.entry.submissionTime)))
    ).sort((a, b) => b - a) // newest first: nearest the head, where the search starts
    const missing = times.filter((t) => state.cutoffs[String(t)] === undefined)
    const unfinished = run.entries.some(({ entry, address, valid }) => {
      if (!valid) return false
      const cutoff = state.cutoffs[String(entry.submissionTime)]
      const saved = cutoff === undefined ? undefined : state.entries[stateKey(address, cutoff)]
      return !saved || (!saved.complete && saved.count < cap)
    })
    // GET /height costs no request of the rate budget: it is read whenever
    // anything is left to ask, so a lagging archive is named as such.
    const height = missing.length > 0 || unfinished ? await getHeight(chainId) : null
    report.archiveHeight = height
    if (missing.length > 0 && height !== null) {
      const clock = new BlockClock(chainId, blockTimes, height)
      // A cutoff is kept for good, so it must be past reorgs: a registered
      // entry's request is days old (3.5 in 2026), far below the margin.
      const margin = envInt("HYPERSYNC_REORG_MARGIN_BLOCKS", 200)
      try {
        for (const time of missing) {
          const cutoff = await clock.firstAtOrAfter(time)
          if (height - cutoff < margin) {
            throw new Error(
              `[transfers] chain ${chainId}: a registration request at ${new Date(time * 1000).toISOString()} is too ` +
                `recent to count up to (block ${cutoff}, within ${margin} blocks of the archive's head ${height}). ` +
                "Retry later."
            )
          }
          state.cutoffs[String(time)] = cutoff
          save(run)
        }
      } finally {
        report.cutoffRequests = clock.requests
      }
      console.log(
        `[transfers] chain ${chainId}: ${missing.length} cutoff block(s) found in ${clock.requests} request(s)` +
          ` (archive height ${height})`
      )
    }
    const cutoffs = run.entries.filter((e) => e.valid).map((e) => state.cutoffs[String(e.entry.submissionTime)])
    if (cutoffs.length > 0) report.cutoffBlocks = { min: Math.min(...cutoffs), max: Math.max(...cutoffs) }
    if (height !== null && unfinished && cutoffs.length > 0 && Math.max(...cutoffs) - 1 > height) {
      throw new Error(
        `[transfers] chain ${chainId}: HyperSync's archive (height ${height}) is behind the cutoff block ` +
          `${Math.max(...cutoffs)}; its node is probably lagging. Retry in a few minutes.`
      )
    }

    // 2) The states to count: one per address and cutoff.
    const states = new Map<string, EntryState>()
    for (const { entry, address, valid } of run.entries) {
      if (!valid) continue
      const cutoff = state.cutoffs[String(entry.submissionTime)]
      const key = stateKey(address, cutoff)
      if (!state.entries[key]) state.entries[key] = newEntryState(address, cutoff)
      states.set(key, state.entries[key])
    }
    const all = Array.from(states.values())
    report.scannedEntries = all.filter((s) => !s.complete && s.count < cap).length

    // 3) Pages: from the lowest block any token still needs, for the tokens
    // that need it, up to the furthest of their cutoffs or the next token's
    // start, whichever comes first.
    let lastLog = 0
    for (;;) {
      const active = all.filter((s) => !s.complete && s.count < cap)
      if (active.length === 0) break
      checkDeadline()
      const from = Math.min(...active.map((s) => s.nextBlock))
      const ready = active.filter((s) => s.nextBlock === from)
      const addresses = Array.from(new Set(ready.map((s) => s.address))).slice(0, ADDRESSES_PER_QUERY)
      const batch = ready.filter((s) => addresses.includes(s.address))
      const later = active.filter((s) => !batch.includes(s) && s.nextBlock > from).map((s) => s.nextBlock)
      const to = Math.min(Math.max(...batch.map((s) => s.cutoff)), ...later)
      if (!(to > from)) throw new Error(`[transfers] internal error: chain ${chainId}, empty range ${from}..${to}`)
      let res: { nextBlock: number; logs: ScanLog[] } | null = null
      for (let attempt = 1; ; attempt++) {
        try {
          res = await scanLogs(chainId, logQuery(addresses, from, to))
        } catch (err) {
          if (isBudgetExceeded(err)) throw err
          throw new Error(`[transfers] chain ${chainId}, blocks ${from}..${to - 1}: ${message(err)}`)
        } finally {
          report.requests++
        }
        if (res.nextBlock > from) break
        if (attempt >= 3) {
          throw new Error(`[transfers] chain ${chainId}: no progress at block ${from} after ${attempt} requests`)
        }
        await sleep(2000 * attempt)
      }
      if (!res) throw new Error("[transfers] internal error: no response")
      if (res.nextBlock > to) {
        throw new Error(`[transfers] chain ${chainId}: nextBlock ${res.nextBlock} is past the requested end ${to}`)
      }
      applyTransferPage(chainId, batch, res.logs, from, res.nextBlock, cap)
      report.logRows += res.logs.length
      save(run)
      if (Date.now() - lastLog > 60000) {
        lastLog = Date.now()
        const left = all.filter((s) => !s.complete && s.count < cap).length
        console.log(`[transfers] chain ${chainId}: ${report.requests} request(s), ${left} of ${all.length} token(s) still counting`)
      }
    }
    report.atCap = all.filter((s) => s.count >= cap).length
    report.elapsedMs = Date.now() - started
    console.log(
      `[transfers] chain ${chainId}: ${all.length} token(s) counted (${report.atCap} at the cap of ${cap}), ` +
        `${report.requests} log request(s), ${report.logRows} log rows`
    )
  }

  // Every chain runs to the end, checkpointing, even when another fails (a
  // lagging archive on one chain leaves the others' counts saved); then the
  // first real failure is thrown.
  const failures: unknown[] = []
  try {
    await forEachConcurrent(runs, concurrency, async (run) => {
      try {
        await countChain(run)
      } catch (err) {
        failures.push(err)
      }
    })
  } finally {
    writer.flush()
  }
  if (failures.length > 0) throw failures.find((err) => !isBudgetExceeded(err)) || failures[0]

  const byKey: TransferCountResult["byKey"] = {}
  for (const run of runs) {
    for (const { entry, address, valid } of run.entries) {
      if (!valid) {
        byKey[entry.key] = { count: 0, atLeast: false, cutoffBlock: 0 }
        continue
      }
      const cutoff = run.state.cutoffs[String(entry.submissionTime)]
      const state = run.state.entries[stateKey(address, cutoff)]
      if (!state || (!state.complete && state.count < cap)) {
        throw new Error(`[transfers] internal error: ${address} on chain ${run.chainId} is not counted up to its cutoff`)
      }
      byKey[entry.key] = { count: state.count, atLeast: !state.complete, cutoffBlock: cutoff }
      // A Transfer event declared without indexed parties (1 topic) or with an
      // indexed amount (4, ERC-721's shape) is not ERC-20's: such a token
      // counts 0 here, which a person should look at.
      if (state.count === 0 && state.otherTopicLogs > 0) {
        console.warn(
          `[transfers] WARNING: chain ${run.chainId}, ${entry.address} (${entry.key}) counts 0, but emitted ` +
            `${state.otherTopicLogs} Transfer log(s) that are not ERC-20's (another number of topics): check it by hand`
        )
      }
    }
  }
  return {
    byKey,
    provenance: {
      since: tokensTransferCountSince(),
      definition: `EVM: ${TOKENS_TRANSFER_DEFINITION}; the scan stops at the cap`,
      cap,
      provider: `hypersync (Transfer log query, JoinNothing, maxNumLogs ${MAX_LOGS_PER_REQUEST})`,
      cutoffs:
        "the first block stamped at or after the registration request, from HyperSync block timestamps: " +
        "timestamp(cutoff - 1) < request time <= timestamp(cutoff)",
      solana:
        "successful signatures, all-time up to the run (the Solana count below; the post cuts only EVM counts at " +
        "the registration request), capped in generate after SOLANA_TX_DIVIDER",
      ...(persist ? { cacheDir: txCountCacheDir() } : {}),
      chains: runs.map((r) => r.report),
    },
  }
}
