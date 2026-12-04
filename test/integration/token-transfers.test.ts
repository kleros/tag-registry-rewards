import { after, afterEach, before, beforeEach, describe, it } from "node:test"
import { strict as assert } from "assert"
import { existsSync, readdirSync } from "fs"
import { join } from "path"
import {
  applyTransferPage,
  BlockClock,
  BlockTimesFn,
  countTokenTransfers,
  LogScanFn,
  ScanLog,
  TOKENS_TRANSFER_DEFINITION,
  TRANSFER_TOPIC,
} from "../../src/utils/token-transfer-count"
import { tokensTransferCountApplies } from "../../src/utils/tokens-count-rule"
import { captureConsole, CapturedConsole } from "../support/console"
import { setEnv, withEnv } from "../support/env"
import { freshDir, readJson, writeJson } from "../support/files"
import { evmAddress } from "../support/fixtures"

// A simulated chain for the Transfer count's seams: Transfer logs by block,
// block timestamps, and pages that end at a block boundary like the server's.
interface SimLog {
  block: number
  tx: string
  address: string
  from: string
  to: string
  amount: bigint
  extraTopic?: boolean // a fourth topic: ERC-721's Transfer
}
const topic = (address: string): string => "0x" + address.replace(/^0x/, "").padStart(64, "0")
const word = (amount: bigint): string => "0x" + amount.toString(16).padStart(64, "0")

class LogChain {
  logs: SimLog[] = []
  logsPerPage = 7
  blocksPerPage = 400
  queries: { from: number; to: number; addresses: string[] }[] = []
  blockQueries: { from: number; to: number }[] = []
  failAfterPages?: number
  private txs = 0
  constructor(public height: number, public time: (block: number) => number = (b) => 1_000_000 + 2 * b) {}

  // `count` transactions moving the token, one per block from `firstBlock`, `step` apart.
  transfers(address: string, firstBlock: number, count: number, step = 1, extra: Partial<SimLog> = {}): string[] {
    const hashes: string[] = []
    for (let i = 0; i < count; i++) hashes.push(this.log(address, firstBlock + i * step, extra))
    return hashes
  }
  log(address: string, block: number, extra: Partial<SimLog> = {}, tx?: string): string {
    const hash = tx || "0x" + (++this.txs).toString(16).padStart(64, "0")
    this.logs.push({ block, tx: hash, address, from: evmAddress(0xf1), to: evmAddress(0xf2), amount: BigInt(5), ...extra })
    this.logs.sort((a, b) => a.block - b.block)
    return hash
  }
  scanLogs: LogScanFn = async (_chainId, query: any) => {
    const selection = query.logs[0]
    assert.deepEqual(selection.topics, [[TRANSFER_TOPIC]])
    assert.equal(query.joinMode, 2)
    assert.ok(query.maxNumLogs > 0)
    const addresses: string[] = selection.address
    const from: number = query.fromBlock
    const to: number = query.toBlock
    this.queries.push({ from, to, addresses })
    if (this.failAfterPages !== undefined && this.queries.length > this.failAfterPages) throw new Error("HyperSync request failed")
    const end = Math.min(to, from + this.blocksPerPage, this.height + 1)
    const rows: SimLog[] = []
    let next = end
    for (const log of this.logs) {
      if (log.block < from || log.block >= end || !addresses.includes(log.address)) continue
      if (rows.length >= this.logsPerPage && log.block !== rows[rows.length - 1].block) {
        next = log.block // a page ends at a block boundary
        break
      }
      rows.push(log)
    }
    return {
      nextBlock: next,
      logs: rows.map((l) => ({
        blockNumber: l.block,
        transactionHash: l.tx,
        address: l.address,
        data: word(l.amount),
        topics: [null, topic(l.from), topic(l.to), ...(l.extraTopic ? [topic(evmAddress(0x721))] : [])],
      })),
    }
  }
  blockTimes: BlockTimesFn = async (_chainId, from, to) => {
    this.blockQueries.push({ from, to })
    const end = Math.min(to, from + 5000, this.height + 1)
    const blocks: { number: number; timestamp: number }[] = []
    for (let b = from; b < end; b++) blocks.push({ number: b, timestamp: this.time(b) })
    return { nextBlock: end, blocks }
  }
  getHeight = async () => this.height
  // What the rule counts, independently: distinct transactions with a moving
  // 3-topic Transfer of the token, below the cutoff.
  truth(address: string, cutoff: number): number {
    const txs = new Set<string>()
    for (const l of this.logs) {
      if (l.address !== address || l.block >= cutoff || l.extraTopic) continue
      if (l.amount === BigInt(0) || l.from === l.to) continue
      txs.add(l.tx)
    }
    return txs.size
  }
  firstBlockAtOrAfter(time: number): number {
    for (let b = 0; b <= this.height; b++) if (this.time(b) >= time) return b
    throw new Error("after the head")
  }
}

const T1 = evmAddress(0x7001)
const T2 = evmAddress(0x7002)
const T3 = evmAddress(0x7003)

let logs: CapturedConsole
let restoreEnv: () => void
let cacheDir: string
before(() => {
  logs = captureConsole()
})
after(() => logs.restore())
beforeEach(() => {
  cacheDir = freshDir("transfers-cache-")
  restoreEnv = setEnv({ TX_COUNT_CACHE: "on", TX_COUNT_CACHE_DIR: cacheDir })
  logs.clear()
})
afterEach(() => restoreEnv())

const count = (chain: LogChain, entries: { key: string; address: string; submissionTime?: number; chainId?: string }[], opts: object = {}) =>
  countTokenTransfers(
    entries.map((e) => ({ chainId: "8453", ...e })),
    { scanLogs: chain.scanLogs, blockTimes: chain.blockTimes, getHeight: chain.getHeight, cap: 50000, ...opts }
  )

describe("Tokens Transfer count (December 2026 rule)", () => {
  it("counts each transaction that moved the token once, before the registration request", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 100, 30, 3) // 30 plain transfers, blocks 100..187
    const twice = chain.log(T1, 300)
    chain.log(T1, 300, {}, twice) // a second Transfer in the same transaction: still one
    chain.log(T1, 301, { amount: BigInt(0) }) // moves nothing
    chain.log(T1, 302, { to: evmAddress(0xf1) }) // to its own sender
    const mixed = chain.log(T1, 303, { amount: BigInt(0) })
    chain.log(T1, 303, {}, mixed) // a zero and a real Transfer in one transaction: counted once
    chain.log(T1, 304, { extraTopic: true }) // ERC-721's 4-topic Transfer
    chain.transfers(T2, 150, 10) // another token in the same queries
    const time = chain.time(5000) // the registration request: block 5000's own second
    chain.transfers(T1, 5000, 5) // at and after the cutoff: not counted
    const res = await count(chain, [
      { key: "a", address: T1.toUpperCase().replace("0X", "0x"), submissionTime: time },
      { key: "b", address: T2, submissionTime: time },
    ])
    assert.equal(res.byKey.a.cutoffBlock, 5000, "the block stamped at the request is left out")
    assert.equal(res.byKey.a.count, 32)
    assert.equal(res.byKey.a.count, chain.truth(T1, 5000))
    assert.equal(res.byKey.a.atLeast, false)
    assert.equal(res.byKey.b.count, 10)
    const report = res.provenance.chains[0]
    assert.equal(report.entries, 2)
    assert.deepEqual(report.cutoffBlocks, { min: 5000, max: 5000 })
    assert.equal(report.atCap, 0)
    assert.equal(report.requests, chain.queries.length)
    assert.ok(chain.queries.every((q) => q.to <= 5000), "nothing asked at or past the cutoff")
    assert.equal(res.provenance.cap, 50000)
    assert.match(res.provenance.definition, /non-zero amount and a sender different from the recipient/)
    assert.equal(res.provenance.cacheDir, cacheDir)
  })

  it("cuts each token at its own block, in shared queries", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 200, 10) // blocks 10..2000
    chain.transfers(T2, 15, 200, 10)
    chain.transfers(T3, 0, 5) // registered twice: two entries, two cutoffs
    const early = chain.time(700) - 1 // between blocks 699 and 700
    const late = chain.time(1501)
    const res = await count(chain, [
      { key: "a", address: T1, submissionTime: early },
      { key: "b", address: T2, submissionTime: late },
      { key: "c1", address: T3, submissionTime: chain.time(3) },
      { key: "c2", address: T3, submissionTime: late },
    ])
    assert.equal(res.byKey.a.cutoffBlock, 700)
    assert.equal(res.byKey.a.count, chain.truth(T1, 700))
    assert.equal(res.byKey.b.cutoffBlock, 1501)
    assert.equal(res.byKey.b.count, chain.truth(T2, 1501))
    assert.equal(res.byKey.c1.count, 3)
    assert.equal(res.byKey.c2.count, 5)
    assert.ok(chain.queries.some((q) => q.addresses.length > 1), "a chain's tokens share their queries")
  })

  it("finds the first block at or after the request where several blocks share a second", async () => {
    const chain = new LogChain(400000, (b) => 2_000_000 + Math.floor(b / 4)) // four blocks a second
    const clock = new BlockClock("42161", chain.blockTimes, chain.height)
    for (const time of [2_000_000 + 12345, 2_000_000 + 99_999, 2_000_000 + 3, 2_000_000 + 77_777]) {
      assert.equal(await clock.firstAtOrAfter(time), chain.firstBlockAtOrAfter(time))
    }
    const cold = clock.requests
    assert.equal(await clock.firstAtOrAfter(2_000_000 + 12346), chain.firstBlockAtOrAfter(2_000_000 + 12346))
    assert.ok(clock.requests - cold <= 1, "a nearby time takes a request or none")
  })

  it("finds it where block times vary a lot, in a bounded number of requests", async () => {
    // quiet stretches of 12 s blocks, then bursts of ten blocks a second
    const time = (b: number): number => {
      const quiet = (n: number) => 12 * n
      if (b < 200_000) return 3_000_000 + quiet(b)
      if (b < 1_200_000) return 3_000_000 + quiet(200_000) + Math.floor((b - 200_000) / 10)
      if (b < 1_300_000) return 3_000_000 + quiet(200_000) + 100_000 + quiet(b - 1_200_000)
      return 3_000_000 + quiet(300_000) + 100_000 + Math.floor((b - 1_300_000) / 10)
    }
    const chain = new LogChain(2_000_000, time)
    const clock = new BlockClock("4663", chain.blockTimes, chain.height)
    const times = [time(1_999_000), time(1_250_000) + 5, time(700_000) + 1, time(150_000) - 7, time(5)]
    for (const t of times) {
      const before = clock.requests
      assert.equal(await clock.firstAtOrAfter(t), chain.firstBlockAtOrAfter(t))
      assert.ok(clock.requests - before <= 30, `${clock.requests - before} requests for one block`)
    }
  })

  it("works from the newest block served when the archive's node lags its reported height", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 12)
    const real = chain.blockTimes
    chain.blockTimes = async (chainId, from, to) => {
      const served = Math.min(to, 20000 - 3) // three blocks behind /height
      if (served <= from) return { nextBlock: from + 1, blocks: [] }
      return real(chainId, from, served)
    }
    const res = await count(chain, [{ key: "a", address: T1, submissionTime: chain.time(19000) }])
    assert.equal(res.byKey.a.cutoffBlock, 19000)
    assert.equal(res.byKey.a.count, 12)
  })

  it("names a lagging archive when the cutoffs are cached and counting is left", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 80, 2)
    const time = chain.time(9000)
    await count(chain, [{ key: "a", address: T1, submissionTime: time }], { cap: 10 })
    const behind = async () => 5000 // below the cached cutoff 9000
    await assert.rejects(
      count(chain, [{ key: "a", address: T1, submissionTime: time }], { cap: 1000, getHeight: behind }),
      /archive \(height 5000\) is behind the cutoff block 9000; its node is probably lagging/
    )
  })

  it("refuses a request too recent to count up to for good (within the reorg margin)", async () => {
    const chain = new LogChain(20000)
    await assert.rejects(
      count(chain, [{ key: "a", address: T1, submissionTime: chain.time(19900) }]),
      /too recent to count up to \(block 19900, within 200 blocks of the archive's head 20000\)/
    )
    const file = join(cacheDir, "evm-transfers-8453.json")
    assert.ok(!existsSync(file) || readJson(file).cutoffs[String(chain.time(19900))] === undefined, "not cached")
  })

  it("refuses an archive that does not reach the request yet", async () => {
    const chain = new LogChain(1000)
    await assert.rejects(count(chain, [{ key: "a", address: T1, submissionTime: chain.time(1000) + 60 }]), /does not reach .* yet/)
  })

  it("stops a token at the cap, and resumes it when the cap is raised", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 120, 2)
    chain.transfers(T2, 10, 20, 2)
    const time = chain.time(9000)
    const capped = await count(chain, [{ key: "a", address: T1, submissionTime: time }, { key: "b", address: T2, submissionTime: time }], { cap: 50 })
    assert.ok(capped.byKey.a.count >= 50 && capped.byKey.a.count < 50 + chain.logsPerPage)
    assert.equal(capped.byKey.a.atLeast, true)
    assert.equal(capped.byKey.b.count, 20)
    assert.equal(capped.byKey.b.atLeast, false)
    assert.equal(capped.provenance.chains[0].atCap, 1)
    const stoppedAt = Math.max(...chain.queries.filter((q) => q.addresses.includes(T1)).map((q) => q.from))
    assert.ok(stoppedAt < 10 + 2 * 120, "T1's later history was not read")

    chain.queries = []
    const raised = await count(chain, [{ key: "a", address: T1, submissionTime: time }, { key: "b", address: T2, submissionTime: time }], { cap: 1000 })
    assert.equal(raised.byKey.a.count, 120, "resumed where it stopped, nothing counted twice")
    assert.equal(raised.byKey.a.atLeast, false)
    assert.ok(chain.queries.every((q) => !q.addresses.includes(T2)), "a finished count is not asked again")
  })

  it("reuses finished counts and cutoffs: a second run asks nothing", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 40, 5)
    const time = chain.time(8000)
    const first = await count(chain, [{ key: "a", address: T1, submissionTime: time }])
    assert.ok(readdirSync(cacheDir).includes("evm-transfers-8453.json"))
    const cache = readJson(join(cacheDir, "evm-transfers-8453.json"))
    assert.equal(cache.definition, TOKENS_TRANSFER_DEFINITION)
    assert.equal(cache.cutoffs[String(time)], 8000)
    chain.queries = []
    chain.blockQueries = []
    const second = await count(chain, [{ key: "a", address: T1, submissionTime: time }])
    assert.deepEqual(second.byKey, first.byKey)
    assert.equal(chain.queries.length, 0)
    assert.equal(chain.blockQueries.length, 0)
    assert.equal(second.provenance.chains[0].requests, 0)
    assert.equal(second.provenance.chains[0].cutoffRequests, 0)
  })

  it("ignores a cache written under another definition", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 40, 5)
    const time = chain.time(8000)
    writeJson(join(cacheDir, "evm-transfers-8453.json"), {
      version: 1,
      definition: "something else",
      chainId: "8453",
      cutoffs: { [String(time)]: 8000 },
      entries: { [`${T1}@8000`]: { address: T1, cutoff: 8000, nextBlock: 8000, complete: true, count: 999 } },
    })
    const res = await count(chain, [{ key: "a", address: T1, submissionTime: time }])
    assert.equal(res.byKey.a.count, 40)
    assert.ok(logs.has("ignoring a cache written with another format or definition"))
  })

  it("resumes an interrupted scan without counting a page twice", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 60, 7)
    const time = chain.time(9000)
    chain.failAfterPages = 3
    await assert.rejects(count(chain, [{ key: "a", address: T1, submissionTime: time }]), /HyperSync request failed/)
    const saved = readJson(join(cacheDir, "evm-transfers-8453.json"))
    const partial = saved.entries[`${T1}@9000`]
    assert.ok(partial.count > 0 && !partial.complete, "the pages before the failure were saved")
    chain.failAfterPages = undefined
    const res = await count(chain, [{ key: "a", address: T1, submissionTime: time }])
    assert.equal(res.byKey.a.count, chain.truth(T1, 9000))
  })

  it("stops on an entry without a registration request time", async () => {
    const chain = new LogChain(20000)
    await assert.rejects(count(chain, [{ key: "item-1", address: T1 }]), /item-1 .*has no registration request time/)
    assert.equal(chain.queries.length + chain.blockQueries.length, 0)
  })

  it("warns about a token counted 0 whose Transfer logs are not ERC-20's", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 3, 1, { extraTopic: true })
    const res = await count(chain, [{ key: "nft", address: T1, submissionTime: chain.time(5000) }])
    assert.equal(res.byKey.nft.count, 0)
    assert.ok(logs.has("(nft) counts 0, but emitted 3 Transfer log(s) that are not ERC-20's"))
  })

  it("gives an invalid address 0, with a warning", async () => {
    const chain = new LogChain(20000)
    const res = await count(chain, [{ key: "a", address: "0x1234", submissionTime: chain.time(100) }])
    assert.deepEqual(res.byKey.a, { count: 0, atLeast: false, cutoffBlock: 0 })
    assert.ok(logs.has('invalid address "0x1234"'))
  })

  it("refuses a page whose logs it did not ask for, and counts none of it", async () => {
    const chain = new LogChain(20000)
    chain.transfers(T1, 10, 5)
    const real = chain.scanLogs
    chain.scanLogs = async (chainId, query) => {
      const res = await real(chainId, query)
      return { ...res, logs: [...res.logs, { ...res.logs[0], address: T3 }] }
    }
    await assert.rejects(count(chain, [{ key: "a", address: T1, submissionTime: chain.time(5000) }]), /unexpected log address/)
    const saved = readJson(join(cacheDir, "evm-transfers-8453.json"))
    assert.equal((saved.entries[`${T1}@5000`] || { count: 0 }).count, 0)
    chain.scanLogs = real
    const res = await count(chain, [{ key: "a", address: T1, submissionTime: chain.time(5000) }])
    assert.equal(res.byKey.a.count, 5)
  })

  it("refuses a page past its end, a log outside it, or no progress", async () => {
    const past = new LogChain(20000)
    const realPast = past.scanLogs
    past.scanLogs = async (chainId, query) => ({ ...(await realPast(chainId, query)), nextBlock: (query as any).toBlock + 1 })
    await assert.rejects(count(past, [{ key: "a", address: T1, submissionTime: past.time(5000) }]), /past the requested end/)

    const outside = new LogChain(20000)
    outside.transfers(T1, 10, 3)
    const realOutside = outside.scanLogs
    outside.scanLogs = async (chainId, query) => {
      const res = await realOutside(chainId, query)
      return { ...res, logs: res.logs.map((l: ScanLog) => ({ ...l, blockNumber: res.nextBlock })) }
    }
    await assert.rejects(count(outside, [{ key: "a", address: T1, submissionTime: outside.time(5000) }]), /outside the page/)

    const stuck = new LogChain(20000)
    stuck.scanLogs = async (_chainId, query) => ({ nextBlock: (query as any).fromBlock, logs: [] })
    const helpers = require("../../src/utils/runtime-helpers")
    const realSleep = helpers.sleep
    helpers.sleep = async () => undefined // the retries' backoff
    try {
      await assert.rejects(count(stuck, [{ key: "a", address: T1, submissionTime: stuck.time(5000) }]), /no progress at block 0 after 3 requests/)
    } finally {
      helpers.sleep = realSleep
    }
  })

  it("persists nothing with the cache off", async () => {
    await withEnv({ TX_COUNT_CACHE: "off" }, async () => {
      const chain = new LogChain(20000)
      chain.transfers(T1, 10, 4)
      const res = await count(chain, [{ key: "a", address: T1, submissionTime: chain.time(5000) }])
      assert.equal(res.byKey.a.count, 4)
      assert.equal(res.provenance.cacheDir, undefined)
    })
    assert.deepEqual(readdirSync(cacheDir), [])
  })
})

describe("applyTransferPage", () => {
  const state = (address: string, cutoff: number) => ({
    address,
    cutoff,
    nextBlock: 0,
    complete: false,
    count: 0,
    events: 0,
    zeroEvents: 0,
    selfEvents: 0,
    otherTopicLogs: 0,
    rawTx: 0,
    firstBlock: null,
    lastBlock: null,
    updatedAt: "",
  })
  const log = (block: number, tx: string, extra: Partial<ScanLog> = {}): ScanLog => ({
    blockNumber: block,
    transactionHash: tx,
    address: T1,
    data: word(BigInt(1)),
    topics: [null, topic(evmAddress(1)), topic(evmAddress(2))],
    ...extra,
  })

  it("keeps what the scan saw, for the audit", () => {
    const s = state(T1, 100)
    applyTransferPage("1", [s], [
      log(5, "0xa"),
      log(5, "0xa"),
      log(6, "0xb", { data: "0x" }),
      log(7, "0xc", { topics: [null, topic(evmAddress(1)), topic(evmAddress(1))] }),
      log(8, "0xd", { topics: [null, topic(evmAddress(1)), topic(evmAddress(2)), topic(evmAddress(3))] }),
    ], 0, 50, 1000)
    assert.deepEqual(
      { count: s.count, events: s.events, zero: s.zeroEvents, self: s.selfEvents, other: s.otherTopicLogs, rawTx: s.rawTx, first: s.firstBlock, last: s.lastBlock, next: s.nextBlock },
      { count: 1, events: 4, zero: 1, self: 1, other: 1, rawTx: 3, first: 5, last: 7, next: 50 }
    )
  })

  it("stops at the cap at a block boundary, past which nothing is counted", () => {
    const s = state(T1, 100)
    applyTransferPage("1", [s], [log(5, "0xa"), log(5, "0xb"), log(6, "0xc"), log(7, "0xd")], 0, 50, 2)
    assert.equal(s.count, 2)
    assert.equal(s.nextBlock, 6)
    assert.equal(s.complete, false)
  })

  it("marks a token complete once the page reaches its cutoff", () => {
    const s = state(T1, 30)
    applyTransferPage("1", [s], [log(5, "0xa"), log(29, "0xb"), log(30, "0xc")], 0, 50, 1000)
    assert.equal(s.count, 2)
    assert.equal(s.nextBlock, 30)
    assert.equal(s.complete, true)
  })

  it("checks every log before counting any", () => {
    const s = state(T1, 100)
    assert.throws(() => applyTransferPage("1", [s], [log(5, "0xa"), log(6, "")], 0, 50, 1000), /without its transaction hash/)
    assert.equal(s.count, 0)
    assert.equal(s.nextBlock, 0)
  })
})

describe("the rule's period", () => {
  const month = (iso: string) => {
    const start = new Date(iso)
    return { start, end: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) }
  }

  it("applies from the November 2026 period, the first paid this way, or the date set", async () => {
    assert.equal(tokensTransferCountApplies(month("2026-10-01T00:00:00Z")), false)
    assert.equal(tokensTransferCountApplies(month("2026-11-01T00:00:00Z")), true)
    assert.equal(tokensTransferCountApplies(month("2026-12-01T00:00:00Z")), true)
    assert.equal(tokensTransferCountApplies(undefined), false)
    await withEnv({ REWARD_TOKENS_TRANSFER_COUNT_SINCE: "2026-12-01" }, () => {
      assert.equal(tokensTransferCountApplies(month("2026-11-01T00:00:00Z")), false)
    })
    await withEnv({ REWARD_TOKENS_TRANSFER_COUNT_SINCE: "2026-13-01" }, () => {
      assert.throws(() => tokensTransferCountApplies(month("2026-12-01T00:00:00Z")), /Invalid REWARD_TOKENS_TRANSFER_COUNT_SINCE/)
    })
  })
})
