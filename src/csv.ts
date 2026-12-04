import { GenerateManifest, Reward, RewardRecord, Transaction } from "./types"

import { createObjectCsvWriter } from "csv-writer"
import { writeFileSync } from "fs"
import { humanizeAmount } from "./transaction-sender"
import conf from "./config"
import { ensureFilesDir, formatRegistry } from "./utils/output-helpers"
import { chainDisplayName } from "./utils/chains"

const rewardsHeader = [
  { id: "submitter", title: "Submitter" },
  { id: "registry", title: "Registry" },
  { id: "chain", title: "Chain" },
  { id: "tagAddress", title: "Address tagged" },
  { id: "latestRequestResolutionTime", title: "Registered at" },
  { id: "txCount", title: "Tx count" },
  { id: "amount", title: "Reward amount" },
]

const transactionsHeader = [
  { id: "recipient", title: "Recipient" },
  { id: "amount", title: "Amount" },
]

const generateTransactions = (rewards: Reward[]): Transaction[] => {
  const transactionMap: { [address: string]: Transaction } = {}
  for (const reward of rewards) {
    if (!transactionMap[reward.recipient]) {
      transactionMap[reward.recipient] = {
        amount: reward.amount,
        recipient: reward.recipient,
      }
    } else {
      transactionMap[reward.recipient].amount = transactionMap[
        reward.recipient
      ].amount.add(reward.amount)
    }
  }
  return Object.values(transactionMap)
}

// Where the rewards came from, recorded in the generate manifest: `send` reads
// the period from it to refuse paying a period twice.
export interface GenerateSource {
  periodStart?: string
  periodEnd?: string
  tagsFile?: string
  gasFile?: string
  formulas?: GenerateManifest["formulas"]
  tokensCount?: GenerateManifest["tokensCount"]
}

const buildCsv = async (rewards: Reward[], source: GenerateSource = {}): Promise<GenerateManifest> => {
  console.info("=== Building csv file ===")
  const filename = new Date().getTime()
  ensureFilesDir()
  const csvWriter = createObjectCsvWriter({
    path: `./${conf.FILES_DIR}/${filename}.csv`,
    header: rewardsHeader,
  })
  const rows = rewards.map((reward) => {
    const { submitter, txCount, latestRequestResolutionTime, tagAddress } =
      reward.contractInfo

    const humanAmount = humanizeAmount(reward.amount)

    const prettierChainName = chainDisplayName(reward.contractInfo.chain)

    return {
      submitter,
      txCount,
      latestRequestResolutionTime: new Date(
        latestRequestResolutionTime * 1000
      ).toISOString(),
      tagAddress,
      registry: formatRegistry(reward.contractInfo.registry),
      chain: prettierChainName,
      amount: humanAmount,
    }
  })

  await csvWriter.writeRecords(rows)
  // also store the transactions to be made as a json
  const transactions = generateTransactions(rewards)

  const transactionsJson = JSON.stringify(transactions)
  writeFileSync(`./${conf.FILES_DIR}/${filename}.json`, transactionsJson, {
    encoding: "utf-8",
  })

  // now, generate a csv with the final transactions that will be sent
  const csvWriterTx = createObjectCsvWriter({
    path: `./${conf.FILES_DIR}/${filename}_tx.csv`,
    header: transactionsHeader,
  })

  const rowsTx = transactions.map((tx) => {
    const { amount, recipient } = tx
    const humanAmount = humanizeAmount(amount)
    return {
      recipient,
      amount: humanAmount,
    }
  })

  await csvWriterTx.writeRecords(rowsTx)

  // Persist breakdown-rich reward records + a manifest so the `document` step
  // can merge submissions with removals for the same period.
  const rewardRecords: RewardRecord[] = rewards.map((reward) => ({
    recipient: reward.recipient,
    id: reward.id,
    registry: reward.contractInfo.registry,
    chain: reward.contractInfo.chain,
    chainName: chainDisplayName(reward.contractInfo.chain),
    tagAddress: reward.contractInfo.tagAddress,
    amount: reward.amount.toString(),
  }))
  const rewardsFile = `${filename}_rewards.json`
  writeFileSync(
    `./${conf.FILES_DIR}/${rewardsFile}`,
    JSON.stringify(rewardRecords, null, 2),
    { encoding: "utf-8" }
  )

  const manifest: GenerateManifest = {
    runId: String(filename),
    generatedAt: new Date().toISOString(),
    ...(source.periodStart && source.periodEnd
      ? { periodStart: source.periodStart, periodEnd: source.periodEnd }
      : {}),
    ...(source.tagsFile ? { tagsFile: source.tagsFile } : {}),
    ...(source.gasFile ? { gasFile: source.gasFile } : {}),
    ...(source.formulas ? { formulas: source.formulas } : {}),
    ...(source.tokensCount ? { tokensCount: source.tokensCount } : {}),
    rewardsFile,
    transactionsFile: `${filename}.json`,
  }
  for (const name of [`${filename}_generate_manifest.json`, "latest_generate_manifest.json"]) {
    writeFileSync(
      `./${conf.FILES_DIR}/${name}`,
      JSON.stringify(manifest, null, 2),
      { encoding: "utf-8" }
    )
  }
  return manifest
}

export default buildCsv
