import { Period } from "../types"
import { parseSinceDate } from "./runtime-helpers"

// The settings of the December 2026 Kleros Token Registry rule (the December
// 2026 Scout incentives post): only transactions that move a token count
// toward its reward, before its registration request, and each count is
// capped. `fetch` counts (utils/token-transfer-count.ts), `generate` caps
// (reward-builder.ts).

// The rule applies from the November 2026 period, the first paid this way:
// the post announced it for December, and the team paid November on it too
// (2026-12-02). Earlier periods keep the count they were paid on, so
// re-running one reproduces what was paid. Override with
// REWARD_TOKENS_TRANSFER_COUNT_SINCE (YYYY-MM-DD), checked at load so a typo
// fails at startup.
const POLICY_START = "2026-11-01"
const sinceSetting = (): string => (process.env.REWARD_TOKENS_TRANSFER_COUNT_SINCE || POLICY_START).trim()
parseSinceDate("REWARD_TOKENS_TRANSFER_COUNT_SINCE", sinceSetting())

export const tokensTransferCountSince = (): string => sinceSetting()

// Whether a period's Tokens entries are counted this way. No period (a caller
// that knows none) gets the earlier count.
export const tokensTransferCountApplies = (period?: Period): boolean =>
  !!period &&
  period.start.getTime() >= parseSinceDate("REWARD_TOKENS_TRANSFER_COUNT_SINCE", sinceSetting()).getTime()

// The cap on a Tokens entry's count, 50,000 in the post: the ceiling `fetch`
// scans an EVM token up to, and the cap `generate` applies (to Solana entries
// after SOLANA_TX_DIVIDER).
const DEFAULT_CAP = 50000
export const tokensTxCap = (): number => {
  const raw = String(process.env.REWARD_TOKENS_TX_CAP || "").trim()
  if (!raw) return DEFAULT_CAP
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid REWARD_TOKENS_TX_CAP="${raw}": expected a whole number >= 1`)
  }
  return value
}
tokensTxCap()
