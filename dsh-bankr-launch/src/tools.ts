/**
 * Tool logic for dsh-bankr-launch.
 *
 * Pure-ish functions over `@bankr/launch-sdk`, kept separate from the
 * Cordis wiring in `index.ts` so they are unit-testable without a harness:
 * - `statusTool` — factory status, chain quotes, pad terms + bond (RPC reads).
 * - `planTool` — launch dry-run: validated plan, predicted token, frozen
 *   terms, approvals, gas estimate. Sends nothing.
 * - `launchTool` — approve → simulate → send a Bankr launch (needs a signer).
 * - `registerPadTool` — register your own open launchpad (pays the bond).
 * - `launchInfoTool` — a launch from chain + trading status + fee state +
 *   Bankr's index entry.
 * - `launchesTool` — Bankr's launch index listing for this chain.
 * - `claimTool` / `claimAllTool` — claim launch fees owed to the wallet.
 *
 * Bigints cross the tool boundary as decimal strings; `jsonSafe` enforces
 * that recursively on the way out. The SDK validates every launch term
 * against the pad's ranges and throws coded, actionable errors — this
 * module translates shapes (decimal string → bigint, name → address) and
 * refuses the one case the SDK cannot do: Bankr's own signed pad (id 0).
 *
 * @module dsh-bankr-launch/tools
 */

import { createHash } from 'node:crypto'
import {
  CHAINS,
  type LaunchChain,
  type LaunchClient,
  type LaunchInput,
} from '@bankr/launch-sdk'
import { erc20Abi, type WalletClient } from 'viem'
import { readContract, waitForTransactionReceipt } from 'viem/actions'
import { parseLaunchpadId, type ChainOpts } from './chain.ts'

export interface ReadDeps {
  client: LaunchClient
  opts: ChainOpts
  /** Launcher for plans when the caller names none (the configured
   * wallet's address, resolved by index.ts without signing). */
  launcher?: `0x${string}` | undefined
}

/** Reads plus a signer: what the execute tools need. `index.ts` builds the
 * wallet client over `ctx.wallet`; tests pass a real or stub client. */
export interface ExecuteDeps extends ReadDeps {
  wallet: WalletClient
  /** The signing wallet's address: launcher and default fee account. */
  account: `0x${string}`
}

/** 0x-prefixed 20-byte address, or an actionable error (never echoes input). */
export function assertAddress(value: unknown, field: string): `0x${string}` {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`dsh-bankr-launch: ${field} must be a 0x-prefixed 20-byte address`)
  }
  return value as `0x${string}`
}

/** Decimal-string bigint, or an actionable error. Safe-integer numbers are
 * accepted too (small values survive JSON losslessly); larger magnitudes
 * must arrive quoted. */
export function big(value: unknown, field: string): bigint {
  try {
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim())
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  } catch { /* fall through to the error below */ }
  throw new Error(`dsh-bankr-launch: ${field} must be a decimal-string integer`)
}

/** Plain number for bps/pips/seconds fields; decimal-string integers are
 * accepted too (models burned by the lossless-JSON rule send everything
 * quoted — rejecting those would trap callers both ways). */
export function num(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    if (Number.isSafeInteger(n)) return n
  }
  throw new Error(`dsh-bankr-launch: ${field} must be a number or decimal-string integer`)
}

/** Recursively render bigints as decimal strings (Infinity-safe) for tool output.
 * Mirrors JSON semantics for the rest: `undefined` (and functions/symbols)
 * are dropped from objects and nulled in arrays — the harness lossless
 * validator rejects `undefined` anywhere, while `JSON.stringify` would
 * silently drop it, hiding the mismatch until boot. */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return value > 0 ? 'infinity' : '-infinity'
  }
  if (Array.isArray(value)) return value.map((v) => jsonSafe(v) ?? null)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol')
        .map(([k, v]) => [k, jsonSafe(v)]),
    )
  }
  return value
}

export interface FeeScheduleArg {
  startPips?: number
  steadyPips?: number
  decaySecs?: number
}

export interface FeeRecipientArg {
  address: string
  shareBps: number
}

/** Tool-boundary launch args. Bigints are decimal strings; everything left
 * unset takes the launchpad's default (read it with `bankr_status`). */
export interface LaunchArgs {
  name: string
  symbol: string
  /** Launcher (msg.sender at the factory). Defaults to the configured
   * wallet; execute tools always launch from the signing wallet. */
  launcher?: string
  /** Launchpad id (decimal string). Defaults to config `launchpadId`.
   * Pad 0 (Bankr's own, Bankr-signed) is refused — register your own
   * pad with `bankr_register_pad` or name an open one. */
  launchpadId?: string | number
  /** Pass `allowBankrPad: true` to attempt pad 0 anyway (the SDK refuses
   * its missing signature with a coded error). */
  allowBankrPad?: boolean
  /** Named quote symbol for the chain ('WETH', 'USDC', …) or a 0x address. */
  quote?: string
  metadataUri?: string
  metadataAdmin?: string
  feeRecipient?: string
  feeRecipients?: FeeRecipientArg[]
  /** Dev buy in the quote's base units (decimal string). Native quote:
   * paid as msg.value; ERC-20 quote: approved to the factory. */
  devBuyAmount?: string
  devBuySlippageBps?: number | string
  /** Start FDV of the whole supply in quote base units (decimal string).
   * Required for quotes Bankr does not list. */
  startFdv?: string
  /** Built-in curve by name: runner_v1 | degen | thin_topside. */
  curveName?: string
  /** Custom curve bands {bands:[{widthTicks,shareBps}…], startFdvUsd?} or
   * {marketCaps:[…]} ranges (pad must allow own curves). */
  curve?: Record<string, unknown> | unknown[]
  /** Total supply in token base units (decimal string). Default: the pad's. */
  supply?: string
  /** Fee schedules in pips: {buy:{startPips,steadyPips,decaySecs}, sell:{…}}
   * or one `schedule` for both directions. Default: the pad's. */
  fees?: { buy?: FeeScheduleArg; sell?: FeeScheduleArg }
  schedule?: FeeScheduleArg
  holderShareBps?: number | string
  autoLpBps?: number | string
  buybackBps?: number | string
  referrerBps?: number | string
  feeCeilingPips?: number | string
  vesting?: {
    bps: number | string
    recipient?: string
    cliffSeconds?: number | string
    durationSeconds?: number | string
  }
  startTime?: number | string
  deadlineSeconds?: number | string
  /** Extension preset/custom input, passed through to the SDK verbatim
   * (e.g. {preset:'sniper_tax', buyPips, sellPips, endSecs}). */
  extension?: Record<string, unknown> | unknown[]
  /** Explicit bytes32 salt. Default (launches): derived deterministically
   * from the canonical launch input so a retry reads back instead of
   * double-launching; pass your own (e.g. vanity-mined) salt to override. */
  salt?: string
}

function buildSchedule(value: FeeScheduleArg | undefined, field: string): FeeScheduleArg | undefined {
  if (value === undefined) return undefined
  const out: FeeScheduleArg = {}
  if (value.startPips !== undefined) out.startPips = num(value.startPips, `${field}.startPips`)
  if (value.steadyPips !== undefined) out.steadyPips = num(value.steadyPips, `${field}.steadyPips`)
  if (value.decaySecs !== undefined) out.decaySecs = num(value.decaySecs, `${field}.decaySecs`)
  return out
}

export interface BuildLaunchOpts {
  /** Derive the salt from the canonical input (launch + read-back path). */
  deterministicSalt?: boolean
}

/**
 * Build an SDK `LaunchInput` from tool args: shape translation and early
 * actionable errors only — every economic range is the SDK's/check's to
 * refuse, on the pad's live terms.
 */
export function buildLaunchInput(
  args: LaunchArgs,
  launcher: `0x${string}`,
  opts: ChainOpts,
  buildOpts: BuildLaunchOpts = {},
): LaunchInput {
  if (typeof args.name !== 'string' || args.name.trim() === '') {
    throw new Error('dsh-bankr-launch: name must be a non-empty string (1-100 characters)')
  }
  if (typeof args.symbol !== 'string' || args.symbol.trim() === '') {
    throw new Error('dsh-bankr-launch: symbol must be a non-empty string (1-20 characters)')
  }
  const from = args.launcher === undefined ? launcher : assertAddress(args.launcher, 'launcher')

  let launchpadId: bigint | undefined
  if (args.launchpadId !== undefined) launchpadId = parseLaunchpadId(args.launchpadId, 'launchpadId')
  else if (opts.launchpadId !== undefined) launchpadId = opts.launchpadId
  if (launchpadId === undefined) {
    throw new Error(
      'dsh-bankr-launch: no launchpadId — register your own open launchpad with '
      + 'bankr_register_pad (or pass an open pad id / set config launchpadId); '
      + "Bankr's own pad (0) is signed by Bankr and this SDK cannot launch on it",
    )
  }
  if (launchpadId === 0n && args.allowBankrPad !== true) {
    throw new Error(
      "dsh-bankr-launch: launchpadId 0 is Bankr's own pad, signed by Bankr — this SDK "
      + 'cannot launch on it. Register your own launchpad with bankr_register_pad or '
      + 'pass an open launchpadId (pass allowBankrPad:true to attempt it anyway).',
    )
  }
  if (args.curveName !== undefined && args.curve !== undefined) {
    throw new Error('dsh-bankr-launch: set curveName or curve, not both')
  }
  if (args.feeRecipient !== undefined && args.feeRecipients !== undefined) {
    throw new Error('dsh-bankr-launch: set feeRecipient or feeRecipients, not both')
  }
  if (args.fees !== undefined && args.schedule !== undefined) {
    throw new Error('dsh-bankr-launch: set fees or schedule, not both')
  }

  const input: Record<string, unknown> = {
    name: args.name,
    symbol: args.symbol,
    launcher: from,
    launchpadId,
  }
  if (args.quote !== undefined) {
    input.quote = /^0x[0-9a-fA-F]{40}$/.test(args.quote)
      ? assertAddress(args.quote, 'quote')
      : args.quote
  }
  if (args.metadataUri !== undefined) input.metadataUri = args.metadataUri
  if (args.metadataAdmin !== undefined) input.metadataAdmin = assertAddress(args.metadataAdmin, 'metadataAdmin')
  if (args.feeRecipient !== undefined) input.feeRecipient = assertAddress(args.feeRecipient, 'feeRecipient')
  if (args.feeRecipients !== undefined) {
    if (!Array.isArray(args.feeRecipients) || args.feeRecipients.length < 1 || args.feeRecipients.length > 10) {
      throw new Error('dsh-bankr-launch: feeRecipients must list 1-10 recipients')
    }
    const recipients = args.feeRecipients.map((r, i) => ({
      address: assertAddress(r?.address, `feeRecipients[${i}].address`),
      shareBps: num(r?.shareBps, `feeRecipients[${i}].shareBps`),
    }))
    const total = recipients.reduce((sum, r) => sum + r.shareBps, 0)
    if (total !== 10_000) {
      throw new Error(`dsh-bankr-launch: feeRecipients shareBps must total 10000, got ${total}`)
    }
    input.feeRecipients = recipients
  }
  if (args.devBuyAmount !== undefined) {
    input.devBuy = {
      amount: big(args.devBuyAmount, 'devBuyAmount'),
      ...(args.devBuySlippageBps === undefined ? {} : { slippageBps: num(args.devBuySlippageBps, 'devBuySlippageBps') }),
    }
  } else if (args.devBuySlippageBps !== undefined) {
    throw new Error('dsh-bankr-launch: devBuySlippageBps needs devBuyAmount')
  }
  if (args.startFdv !== undefined) input.startFdv = big(args.startFdv, 'startFdv')
  if (args.curveName !== undefined) input.curve = args.curveName
  else if (args.curve !== undefined) input.curve = args.curve
  if (args.supply !== undefined) input.supply = big(args.supply, 'supply')
  if (args.fees !== undefined) {
    input.fees = {
      buy: buildSchedule(args.fees.buy, 'fees.buy'),
      sell: buildSchedule(args.fees.sell, 'fees.sell'),
    }
  }
  if (args.schedule !== undefined) input.schedule = buildSchedule(args.schedule, 'schedule')
  if (args.holderShareBps !== undefined) input.holderShareBps = num(args.holderShareBps, 'holderShareBps')
  if (args.autoLpBps !== undefined) input.autoLpBps = num(args.autoLpBps, 'autoLpBps')
  if (args.buybackBps !== undefined) input.buybackBps = num(args.buybackBps, 'buybackBps')
  if (args.referrerBps !== undefined) input.referrerBps = num(args.referrerBps, 'referrerBps')
  if (args.feeCeilingPips !== undefined) input.feeCeilingPips = num(args.feeCeilingPips, 'feeCeilingPips')
  if (args.vesting !== undefined) {
    input.vesting = {
      bps: num(args.vesting.bps, 'vesting.bps'),
      ...(args.vesting.recipient === undefined ? {} : { recipient: assertAddress(args.vesting.recipient, 'vesting.recipient') }),
      ...(args.vesting.cliffSeconds === undefined ? {} : { cliffSeconds: num(args.vesting.cliffSeconds, 'vesting.cliffSeconds') }),
      ...(args.vesting.durationSeconds === undefined ? {} : { durationSeconds: num(args.vesting.durationSeconds, 'vesting.durationSeconds') }),
    }
  }
  if (args.startTime !== undefined) input.startTime = num(args.startTime, 'startTime')
  if (args.deadlineSeconds !== undefined) input.deadlineSeconds = num(args.deadlineSeconds, 'deadlineSeconds')
  if (args.extension !== undefined) input.extension = args.extension
  if (args.salt !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(args.salt)) {
      throw new Error('dsh-bankr-launch: salt must be a 0x-prefixed bytes32 hex string')
    }
    input.salt = args.salt
  } else if (buildOpts.deterministicSalt === true) {
    // Derived from the canonical input (sans salt): the same launch intent
    // always predicts the same token, which is what makes commit-point
    // read-back (verifyLaunch) possible after a timeout or restart.
    input.salt = `0x${createHash('sha256').update(JSON.stringify(jsonSafe(input))).digest('hex')}`
  }
  return input as unknown as LaunchInput
}

export interface StatusArgs {
  launchpadId?: string | number
}

/** Live chain status plus, for a pad id (arg or config), its bound terms
 * and the registration bond — everything an agent needs before planning,
 * registering, or launching. */
export async function statusTool(deps: ReadDeps, args: StatusArgs): Promise<unknown> {
  const caps = CHAINS[deps.opts.chain]
  const status = await deps.client.status()
  const settings = deps.client.contracts().settings
  const [levers] = await Promise.all([settings.levers()])
  const padId = args.launchpadId !== undefined
    ? parseLaunchpadId(args.launchpadId, 'launchpadId')
    : deps.opts.launchpadId
  const pad = padId === undefined ? undefined : await settings.pad(padId)
  return jsonSafe({
    chain: caps.chain,
    chainId: caps.chainId,
    quotes: Object.fromEntries(
      Object.entries(caps.quotes).map(([symbol, q]) => [symbol, { address: q.address, decimals: q.decimals }]),
    ),
    defaultQuote: caps.defaultQuote,
    status,
    registrationBondWei: (levers as { registrationBondWei?: bigint }).registrationBondWei,
    levers,
    ...(padId === undefined ? {} : { launchpadId: padId.toString(), pad }),
    note: status.paused
      ? 'Launches are paused at the factory — nothing can launch right now.'
      : status.gated
        ? 'Only Bankr\'s own launchpad (0) may launch here; own-pad launches are gated off.'
        : 'Own-pad launches are open (register one with bankr_register_pad, or pass an open launchpadId).',
  })
}

/** Dry-run: the validated plan with predicted token/pool, frozen terms,
 * approvals, economics and gas estimate. Sends nothing; a plan goes stale
 * (start tick / authorization are fixed in it), so re-plan before sending. */
export async function planTool(deps: ReadDeps, args: LaunchArgs): Promise<unknown> {
  const launcher = (args.launcher === undefined
    ? deps.launcher
    : assertAddress(args.launcher, 'launcher')) as `0x${string}` | undefined
  if (launcher === undefined) {
    throw new Error(
      "dsh-bankr-launch: bankr_plan needs a launcher address — pass 'launcher' or "
      + "configure a 'wallet' (its address becomes the launcher)",
    )
  }
  const input = buildLaunchInput(args, launcher, deps.opts)
  const plan = await deps.client.plan(input)
  return jsonSafe(plan)
}

/** Send a launch: the SDK approves any ERC-20 dev buy, simulates, sends,
 * and parses the receipt (re-planning on a moved tick / lapsed pin before
 * anything is broadcast). The wallet funds gas and any dev buy. */
export async function launchTool(deps: ExecuteDeps, args: LaunchArgs): Promise<unknown> {
  if (args.launcher !== undefined && assertAddress(args.launcher, 'launcher') !== deps.account) {
    throw new Error(
      'dsh-bankr-launch: launcher must be the signing wallet address '
      + `(${deps.account}); the signed account is msg.sender at the factory`,
    )
  }
  const input = buildLaunchInput(args, deps.account, deps.opts, { deterministicSalt: true })
  const result = await deps.client.launch(input)
  return jsonSafe(result)
}

export interface LaunchInfoArgs {
  token: string
  /** Fee account to read (default: the launch's first fee recipient). */
  account?: string
}

/** One launch, read whole: chain facts, trading status, the account's fee
 * state, and Bankr's index entry (null until indexed). */
export async function launchInfoTool(deps: ReadDeps, args: LaunchInfoArgs): Promise<unknown> {
  const token = assertAddress(args.token, 'token')
  const account = args.account === undefined ? undefined : assertAddress(args.account, 'account')
  const info = await deps.client.launchInfo(token)
  if (info === null) {
    return jsonSafe({
      token,
      info: null,
      note: `not a Bankr launch on ${deps.opts.chain} (chain ${deps.opts.chainId})`,
    })
  }
  const [trading, fees, index] = await Promise.all([
    deps.client.tradingStatus(token),
    deps.client.fees.get(token, account),
    deps.client.index.launch(token).catch(() => null),
  ])
  return jsonSafe({ token, info, trading, fees, index })
}

export interface LaunchesArgs {
  launchpadId?: string | number
  launcher?: string
  builder?: string
  q?: string
  limit?: number | string
  cursor?: string
  visibility?: string
}

/** Bankr's launch index on this chain, newest first. On Ethereum/BNB every
 * indexed launch is hidden with null market data — pass visibility:'all'
 * there for usable reads. */
export async function launchesTool(deps: ReadDeps, args: LaunchesArgs): Promise<unknown> {
  if (args.visibility !== undefined && args.visibility !== 'listed' && args.visibility !== 'all') {
    throw new Error('dsh-bankr-launch: visibility must be "listed" or "all"')
  }
  const query: Record<string, unknown> = {}
  if (args.launchpadId !== undefined) query.launchpad = parseLaunchpadId(args.launchpadId, 'launchpadId').toString()
  if (args.launcher !== undefined) query.launcher = assertAddress(args.launcher, 'launcher')
  if (args.builder !== undefined) query.builder = args.builder
  if (args.q !== undefined) query.q = args.q
  if (args.cursor !== undefined) query.cursor = args.cursor
  if (args.visibility !== undefined) query.visibility = args.visibility
  if (args.limit !== undefined) {
    query.limit = Math.min(100, Math.max(1, Math.round(num(args.limit, 'limit'))))
  }
  const page = await deps.client.index.launches(query as never)
  return jsonSafe(page)
}

export interface RegisterPadArgs {
  /** Pad operator (default: the signing wallet, which also sends the tx). */
  operator?: string
  /** Pad payees: {address, shareBps} each — the pad's take of every fee.
   * Default: the signing wallet at 10000 (all of the pad's share). */
  payees?: FeeRecipientArg[]
  metadataUri?: string
}

/** Send one unsigned tx through the signing wallet and require success. */
async function sendTx(deps: ExecuteDeps, tx: { to: `0x${string}`; data: `0x${string}`; value: bigint; gas?: bigint }) {
  const hash = await deps.wallet.sendTransaction({
    account: deps.account,
    chain: CHAINS[deps.opts.chain].viemChain,
    to: tx.to,
    data: tx.data,
    value: tx.value,
    ...(tx.gas === undefined ? {} : { gas: tx.gas }),
  })
  const receipt = await waitForTransactionReceipt(deps.client.publicClient as never, { hash })
  if (receipt.status !== 'success') {
    throw new Error(`dsh-bankr-launch: transaction ${hash} reverted`)
  }
  return receipt
}

/** Register your own open launchpad: one transaction paying the registry
 * bond (read it via bankr_status). The pad starts from the owner's
 * template; launches on it need no Bankr signature. Returns the new id. */
export async function registerPadTool(deps: ExecuteDeps, args: RegisterPadArgs): Promise<unknown> {
  const operator = args.operator === undefined ? deps.account : assertAddress(args.operator, 'operator')
  const payees = (args.payees ?? [{ address: deps.account, shareBps: 10_000 }]).map((p, i) => ({
    address: assertAddress(p?.address, `payees[${i}].address`),
    shareBps: num(p?.shareBps, `payees[${i}].shareBps`),
  }))
  if (payees.length === 0) {
    throw new Error('dsh-bankr-launch: payees must list at least one pad payee')
  }
  const status = await deps.client.status()
  if (status.paused) throw new Error('dsh-bankr-launch: launches are paused at the factory; cannot register a launchpad')
  if (status.gated) throw new Error("dsh-bankr-launch: only Bankr's own launchpad may launch here (gated); cannot register a launchpad")
  const launchpads = deps.client.contracts().launchpads
  const tx = await launchpads.register({
    operator,
    payees,
    ...(args.metadataUri === undefined ? {} : { metadataUri: args.metadataUri }),
  })
  const receipt = await sendTx(deps, tx)
  const launchpadId = launchpads.launchpadIdFromReceipt(receipt)
  return jsonSafe({
    launchpadId: launchpadId.toString(),
    txHash: receipt.transactionHash,
    operator,
    payees,
    bondWei: tx.value.toString(),
    note: 'Pass this launchpadId to bankr_plan/bankr_launch (or set config launchpadId) — launches on your own open pad need no signature.',
  })
}

export interface ClaimArgs {
  token: string
  /** Fee account (default: the signing wallet). */
  account?: string
  /** Claim one currency only ('token' | 'quote'); default both. */
  side?: string
}

/** Claim one launch's fees for the account: reads the claimable state,
 * builds the claim tx(s), sends them, returns the hashes. */
export async function claimTool(deps: ExecuteDeps, args: ClaimArgs): Promise<unknown> {
  const token = assertAddress(args.token, 'token')
  const account = args.account === undefined ? deps.account : assertAddress(args.account, 'account')
  if (args.side !== undefined && args.side !== 'token' && args.side !== 'quote') {
    throw new Error('dsh-bankr-launch: side must be "token" or "quote"')
  }
  const before = await deps.client.fees.get(token, account)
  const txs = await deps.client.fees.buildClaim(token, account, args.side === undefined ? undefined : { side: args.side })
  const txHashes: string[] = []
  for (const tx of txs) {
    const receipt = await sendTx(deps, tx)
    txHashes.push(receipt.transactionHash)
  }
  return jsonSafe({
    token,
    account,
    side: args.side ?? 'both',
    claimableTokenBefore: before.claimableToken,
    claimableQuoteBefore: before.claimableQuote,
    txHashes,
  })
}

/** Claim everything the account is owed on this chain (all launches plus
 * pull balances), per Bankr's account index. Refused on forks. */
export async function claimAllTool(deps: ExecuteDeps, args: { account?: string }): Promise<unknown> {
  const account = args.account === undefined ? deps.account : assertAddress(args.account, 'account')
  const { txs, plan } = await deps.client.fees.buildClaimAll(account)
  const txHashes: string[] = []
  for (const tx of txs) {
    const receipt = await sendTx(deps, tx)
    txHashes.push(receipt.transactionHash)
  }
  return jsonSafe({ account, txHashes, plan })
}

// ── Exactly-once: attempt ledger + commit-point read-back ────────────────
// The SDK's launch()/claim sends wait for receipts; a caller timeout can
// leave no hash to look up. The ledger closes that hole without touching
// the SDK: runs attach to in-flight sends, late settles are recorded for
// the retry (the raced send is never cancelled), and chain read-back —
// the deterministic-salt predicted token for launches, zero claimable
// for claims — covers restarts. Register-pad and claim-all have no
// reliable read-back (a pad id is only in its receipt; owed-state moves
// with every trade), so they rely on the ledger alone. The wallet lane
// (withWalletLane) serializes sends per wallet so concurrent executes
// never share a nonce.

/** Test seam: bounds one execute's receipt wait (production: three minutes). */
export const internals = { executeTimeoutMs: 180_000 }

/** Chain read-back verdict: committed, provably absent, or unreadable. */
export type VerifyResult<T> =
  | { state: 'committed'; value: T }
  | { state: 'absent' }
  | { state: 'unreadable' }

/** Where one `run` result came from: this call sent, the ledger replayed, or chain read-back verified. */
export interface RunResult<T> {
  value: T
  source: 'sent' | 'ledger' | 'verified'
}

/** Options for {@link ExecuteLedger.run}. */
export interface RunOptions<T> {
  /** Bound for this caller's wait (the send itself is never cancelled). */
  timeoutMs: number
  /** Ambiguous-timeout error (thrown to the caller; the attempt stays live). */
  onTimeout: (ms: number) => Error
  /** Chain read-back consulted before sending (restart cover). */
  verify?: () => Promise<VerifyResult<T>>
}

interface Attempt {
  status: 'starting' | 'running' | 'settled' | 'failed'
  value?: unknown
  promise: Promise<unknown>
}

/** Stable attempt key for one launch intent: the deterministic salt IS the
 * intent hash (invalid args throw, as in the send path). */
export function launchKeyFor(args: LaunchArgs, launcher: `0x${string}`, opts: ChainOpts): string {
  const input = buildLaunchInput(args, launcher, opts, { deterministicSalt: true }) as unknown as { salt?: string }
  return `launch:${input.salt}`
}

/** Stable attempt key for one pad registration (operator, payees, branding). */
export function registerPadKeyFor(args: RegisterPadArgs, operator: `0x${string}`): string {
  const canonical = jsonSafe({
    operator,
    payees: args.payees ?? [{ address: operator, shareBps: 10_000 }],
    metadataUri: args.metadataUri ?? '',
  })
  return `pad:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`
}

/** Stable attempt key for one fee claim (token, account, side). */
export function claimKeyFor(args: ClaimArgs, account: `0x${string}`): string {
  const token = assertAddress(args.token, 'token')
  const who = args.account === undefined ? account : assertAddress(args.account, 'account')
  const side = args.side ?? 'both'
  if (side !== 'both' && side !== 'token' && side !== 'quote') {
    throw new Error('dsh-bankr-launch: side must be "token" or "quote"')
  }
  return `claim:${token.toLowerCase()}:${who.toLowerCase()}:${side}`
}

/** Stable attempt key for one claim-all (account). */
export function claimAllKeyFor(account: `0x${string}`): string {
  return `claim-all:${account.toLowerCase()}`
}

/** Race one send against this caller's deadline (the send itself is never cancelled). */
function raceTimeout<T>(work: Promise<T>, ms: number, onTimeout: (ms: number) => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(onTimeout(ms)), ms)
      }),
    ])
  } finally {
    // The timer belongs to the race, not the work: release it when the
    // work settles (clearing an already-fired timer is a no-op).
    if (timer !== undefined) {
      const release = timer
      void work.then(() => clearTimeout(release), () => clearTimeout(release))
    }
  }
}

/**
 * One attempt ledger per plugin mount: concurrent runs for one key share a
 * single send, settled runs replay, and a timed-out caller leaves the send
 * running so the retry finds the late result instead of double-sending.
 */
export class ExecuteLedger {
  private readonly attempts = new Map<string, Attempt>()

  /**
   * Run one keyed send exactly once.
   * @param key - the attempt key (launch/claim key fn).
   * @param send - the send itself (already wallet-lane-wrapped by the caller).
   * @param opts - timeout plus optional chain read-back.
   * @returns the value and where it came from.
   */
  run<T>(key: string, send: () => Promise<T>, opts: RunOptions<T>): Promise<RunResult<T>> {
    const prior = this.attempts.get(key) as Attempt | undefined
    if (prior !== undefined && prior.status === 'settled') {
      return Promise.resolve({ value: prior.value as T, source: 'ledger' as const })
    }
    if (prior !== undefined && prior.status !== 'failed') {
      return (prior.promise as Promise<T>).then(value => ({ value, source: 'ledger' as const }))
    }
    // Claim the key synchronously: concurrent runs attach to the gate
    // instead of verifying/sending twice.
    let resolveGate!: (value: T) => void
    let rejectGate!: (error: unknown) => void
    const gate = new Promise<T>((resolve, reject) => {
      resolveGate = resolve
      rejectGate = reject
    })
    // Followers attach via derived promises; sink the base rejection.
    void gate.catch(() => undefined)
    this.attempts.set(key, { status: 'starting', promise: gate as Promise<unknown> })
    return this.execute(key, resolveGate, rejectGate, send, opts)
  }

  /** Read-back peek for exactly-once hooks: replay, unknown, or undefined (verify, then send). */
  peek(key: string): { kind: 'replay'; value: unknown } | { kind: 'unknown' } | undefined {
    const prior = this.attempts.get(key)
    if (prior === undefined || prior.status === 'failed') return undefined
    if (prior.status === 'settled') return { kind: 'replay', value: prior.value }
    return { kind: 'unknown' }
  }

  private async execute<T>(
    key: string,
    resolveGate: (value: T) => void,
    rejectGate: (error: unknown) => void,
    send: () => Promise<T>,
    opts: RunOptions<T>,
  ): Promise<RunResult<T>> {
    if (opts.verify !== undefined) {
      let verdict: VerifyResult<T>
      try {
        verdict = await opts.verify()
      } catch {
        verdict = { state: 'unreadable' }
      }
      if (verdict.state === 'committed') {
        this.attempts.set(key, { status: 'settled', value: verdict.value, promise: Promise.resolve(verdict.value) })
        resolveGate(verdict.value)
        return { value: verdict.value, source: 'verified' }
      }
      // Absent or unreadable: fall through to the send (an unreadable
      // chain fails loud inside the send's own reads).
    }
    let task: Promise<T>
    try {
      task = send()
    } catch (error: unknown) {
      // Thrown before anything was sent (invalid args): retryable, no record.
      this.attempts.set(key, { status: 'failed', promise: Promise.reject(error) })
      this.attempts.get(key)?.promise.catch(() => undefined)
      rejectGate(error)
      throw error
    }
    this.attempts.set(key, { status: 'running', promise: task as Promise<unknown> })
    // Late settle: the raced send is never cancelled, so record whatever
    // it eventually decides for the retry. Sink the derived rejection —
    // the base task's rejection still reaches the racer and followers.
    void task.then(
      (value) => {
        this.attempts.set(key, { status: 'settled', value, promise: Promise.resolve(value) })
        resolveGate(value)
      },
      (error: unknown) => {
        if (this.attempts.get(key)?.status === 'running') {
          this.attempts.set(key, { status: 'failed', promise: Promise.reject(error) })
          this.attempts.get(key)?.promise.catch(() => undefined)
        }
        rejectGate(error)
      },
    ).catch(() => undefined)
    const value = await raceTimeout(task, opts.timeoutMs, opts.onTimeout)
    return { value, source: 'sent' }
  }
}

/**
 * Commit-point read-back for `bankr_launch`: the launch salt is derived
 * deterministically from the canonical input, so `plan()` predicts the
 * exact token a committed launch created. `launchInfo` non-null at that
 * address plus an ERC-20 name match proves OUR launch landed (a stranger
 * cannot collide the salt-derived CREATE2 address with a different name).
 * The original result (tx hash) is unrecoverable — the replay value says
 * exactly that.
 */
export async function verifyLaunch(
  client: LaunchClient,
  opts: ChainOpts,
  args: LaunchArgs,
  launcher: `0x${string}`,
): Promise<VerifyResult<unknown>> {
  let input: LaunchInput
  try {
    input = buildLaunchInput(args, launcher, opts, { deterministicSalt: true })
  } catch {
    return { state: 'unreadable' } // invalid args: let the send surface the real error
  }
  let plan
  try {
    plan = await client.plan(input)
  } catch {
    return { state: 'unreadable' }
  }
  let info
  try {
    info = await client.launchInfo(plan.predictedToken)
  } catch {
    return { state: 'unreadable' }
  }
  if (info === null) return { state: 'absent' }
  let name: unknown
  try {
    name = await readContract(client.publicClient, {
      address: plan.predictedToken,
      abi: erc20Abi,
      functionName: 'name',
    })
  } catch {
    name = undefined
  }
  if (name !== args.name) return { state: 'absent' }
  return {
    state: 'committed',
    value: {
      txHash: `unknown:verified-on-chain:${plan.predictedToken}`,
      token: plan.predictedToken,
      poolId: plan.poolId,
      chain: opts.chain,
      launchpadId: plan.launchpadId.toString(),
      symbol: args.symbol,
    },
  }
}

/**
 * Commit-point read-back for `bankr_claim`: an account with nothing
 * claimable on the launch any more (both currencies zero) has been
 * claimed — by this attempt or an earlier one; either way the claim
 * holds and re-claiming would move nothing.
 */
export async function verifyClaim(
  client: LaunchClient,
  token: `0x${string}`,
  account: `0x${string}`,
): Promise<VerifyResult<unknown>> {
  let state
  try {
    state = await client.fees.get(token, account)
  } catch {
    return { state: 'unreadable' }
  }
  if (state.claimableToken > 0n || state.claimableQuote > 0n) return { state: 'absent' }
  return {
    state: 'committed',
    value: {
      token,
      account,
      txHash: `unknown:verified-by-fee-state:${token}`,
    },
  }
}

export type { LaunchChain }
