/**
 * dsh-bankr-launch — Bankr token launcher for DeepSeek Harness, over
 * `@bankr/launch-sdk` (replaces the retired mint.club dsh-royalty-router).
 *
 * Eight model-facing tools:
 * - `bankr_status` — factory status, chain quotes, pad terms + bond (read).
 * - `bankr_plan` — launch dry-run: predicted token, frozen terms,
 *   approvals, gas estimate. Sends nothing (read).
 * - `bankr_launch` — plan → approve → simulate → send (execute).
 * - `bankr_register_pad` — register your own open launchpad, paying the
 *   registry bond; the SDK cannot launch on Bankr's signed pad 0 (execute).
 * - `bankr_launch_info` — chain facts + trading status + fee state +
 *   index entry for one token (read).
 * - `bankr_launches` — Bankr's launch index listing for this chain (read).
 * - `bankr_claim` — claim one launch's fees for the wallet (execute).
 * - `bankr_claim_all` — claim everything owed on this chain (execute).
 *
 * Reads are free (`presentCall: {kind:'read'}`) — no signing, no spending.
 * Execute tools (`presentCall: {kind:'execute'}`) sign per operation
 * through `ctx.wallet` (the dsh-storage-synapse `toAccount` bridge
 * pattern; works with both `ows` and `raw` providers) and need a
 * `wallet` name in config plus `dsh-wallet` + `dsh-wallet-ethereum`
 * mounted. No new custody code: configuration carries names, never keys.
 * The plugin declares `inject = ['tools', 'wallet']`, so both must be
 * mounted (reads never sign, but Cordis forbids touching undeclared
 * services).
 *
 * Agent workflow: `bankr_status` (paused/gated? bond? pad terms) →
 * `bankr_register_pad` once per chain → `bankr_plan` (show the frozen
 * terms) → `bankr_launch` with the returned/intended `launchpadId` →
 * `bankr_launch_info` to verify → `bankr_claim`/`bankr_claim_all` to
 * sweep the keep.
 *
 * @module dsh-bankr-launch
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import type { LaunchClient } from '@bankr/launch-sdk'
// Type-only: the read-back hook contract (runtime access to the guard stays
// optional via `ctx.reflect.get`, so this plugin mounts cleanly unguarded).
import type { CheckContext, CheckDecision } from 'dsh-exactly-once'
import { createExecuteClient, createReadClient, resolveChainOpts, type ChainOpts } from './chain.ts'
import {
  claimAllKeyFor,
  claimAllTool,
  claimKeyFor,
  claimTool,
  ExecuteLedger,
  internals,
  launchInfoTool,
  launchKeyFor,
  launchTool,
  launchesTool,
  planTool,
  registerPadKeyFor,
  registerPadTool,
  statusTool,
  verifyClaim,
  verifyLaunch,
} from './tools.ts'
import type {
  ClaimArgs,
  LaunchArgs,
  RegisterPadArgs,
} from './tools.ts'
import {
  createSigningWallet,
  requireWalletName,
  resolveWalletAddress,
  withWalletLane,
} from './wallet.ts'

export { createExecuteClient, createReadClient, resolveChainOpts } from './chain.ts'
export type { ChainOpts, LaunchChain } from './chain.ts'
export {
  createSigningAccount,
  createSigningWallet,
  requireWalletName,
  resolveWalletAddress,
  withWalletLane,
} from './wallet.ts'
export * from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** A Bankr launch committed through `bankr_launch`. */
    'bankr/launched'(event: {
      chain: string
      token?: string
      symbol?: string
      tx?: string
      launchpadId?: string
    }): void
    /** A launchpad registration committed through `bankr_register_pad`. */
    'bankr/pad-registered'(event: {
      chain: string
      launchpadId?: string
      tx?: string
    }): void
    /** A fee claim committed through `bankr_claim`. */
    'bankr/claimed'(event: {
      chain: string
      token?: string
      tx?: string
      claimableTokenBefore?: string
      claimableQuoteBefore?: string
    }): void
  }
}

/** Cordis plugin name. */
export const name = 'bankr-launch'
/**
 * Tool registry plus the wallet seam. Cordis only lets a plugin touch
 * services it declares, so the wallet must be listed even though only the
 * execute tools sign — reads never invoke `ctx.wallet.sign*`, but the
 * plugin stays dormant where `dsh-wallet` is not mounted (same shape as
 * `dsh-storage-synapse`). `dsh-wallet-ethereum` is additionally required
 * for actual signing.
 */
export const inject = ['tools', 'wallet'] as const

/** Plugin configuration — chain, RPC, default pad, signing wallet. No secrets. */
export interface Config {
  /** SDK chain name: base | robinhood | arbitrum | arc | ethereum | bnb (default base). */
  readonly chain?: string
  /** EIP-155 chain id; names the chain when `chain` is unset (default 8453). */
  readonly chainId?: number
  /** RPC endpoint. SDK chain default when unset; required on Arc. */
  readonly rpcUrl?: string
  /** Default launchpad id (decimal string) for plans/launches naming none.
   * Set it after `bankr_register_pad` returns your pad id. */
  readonly launchpadId?: string
  /**
   * dsh-wallet name that signs `bankr_launch` / `bankr_register_pad` /
   * `bankr_claim` / `bankr_claim_all`. Reads work without it (plans then
   * need an explicit `launcher` arg).
   */
  readonly wallet?: string
  /** Register launches with Bankr's index at 5 confirmations (default true). */
  readonly indexRegistration?: boolean
  /** Bankr API base URL override (default https://api.bankr.bot). */
  readonly apiUrl?: string
}

export const Config: z<Config> = z.object({
  chain: z.string().default('base'),
  chainId: z.number(),
  rpcUrl: z.string(),
  launchpadId: z.string(),
  wallet: z.string(),
  indexRegistration: z.boolean().default(true),
  apiUrl: z.string(),
})

function renderJson(value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const launchShape = {
  name: { type: 'string', required: true, description: 'Token name (1-100 characters).' },
  symbol: { type: 'string', required: true, description: 'Token symbol (1-20 characters).' },
  launchpadId: { type: 'string', description: "Launchpad id (decimal string). Defaults to config launchpadId. Pad 0 is Bankr's signed pad — register your own with bankr_register_pad; never launch on 0." },
  launcher: { type: 'string', description: 'Launcher address (0x...). Defaults to the configured wallet; launches always send from the signing wallet.' },
  quote: { type: 'string', description: "Quote symbol for this chain (e.g. 'WETH', 'USDC') or a 0x token address. Default: the chain's wrapped native." },
  metadataUri: { type: 'string', description: 'Token metadata URI (e.g. an ipfs:// link); fixed at launch unless metadataAdmin is named.' },
  metadataAdmin: { type: 'string', description: 'Address that may replace metadataUri after launch (0x...). Omit to fix the URI forever.' },
  feeRecipient: { type: 'string', description: 'Creator fee recipient (0x...). Default: the launcher. Set this OR feeRecipients, not both.' },
  feeRecipients: { type: 'array', description: 'Creator take split: [{address, shareBps}] 1-10 entries, shareBps totaling 10000. Alternative to feeRecipient.' },
  devBuyAmount: { type: 'string', description: 'Dev buy in the quote\'s base units. MUST be a decimal string in quotes (whole wei); JSON numbers are rejected as lossy. The wallet funds it (native msg.value or an ERC-20 approval the SDK sends first).' },
  devBuySlippageBps: { type: 'number', description: 'Dev-buy slippage floor in bps (default 200). Needs devBuyAmount.' },
  startFdv: { type: 'string', description: 'Start FDV of the whole supply in quote base units (decimal string). Required for quotes Bankr does not list.' },
  curveName: { type: 'string', description: "Built-in curve: 'runner_v1' (default), 'degen', or 'thin_topside'. Set curveName OR curve, not both." },
  curve: { type: 'object', additionalProperties: true, description: 'Custom curve: {bands:[{widthTicks,shareBps}]} (last band widthTicks 0) or {marketCaps:[…]} ranges. Only on pads that allow own curves.' },
  supply: { type: 'string', description: 'Total supply in token base units (decimal string). Default: the pad\'s.' },
  fees: { type: 'object', additionalProperties: true, description: 'Fee schedules in pips: {buy:{startPips,steadyPips,decaySecs}, sell:{…}}. Default: the pad\'s. Set fees OR schedule, not both.' },
  schedule: { type: 'object', additionalProperties: true, description: 'One fee schedule {startPips,steadyPips,decaySecs} for both directions. Alternative to fees.' },
  holderShareBps: { type: 'number', description: 'Fees to coin holders, bps of the creator take (10000 = all of it). Default: the pad\'s.' },
  autoLpBps: { type: 'number', description: 'Auto-liquidity share of the creator side, bps. Default: the pad\'s.' },
  buybackBps: { type: 'number', description: 'Buyback share of the creator side, bps. Default: the pad\'s.' },
  referrerBps: { type: 'number', description: 'Referrer slice of each fee, bps of the fee. Default: the pad\'s.' },
  feeCeilingPips: { type: 'number', description: 'With an extension: max base+extension fee together, in pips. Default: the pad\'s.' },
  vesting: { type: 'object', additionalProperties: true, description: 'Creator vesting: {bps, recipient?, cliffSeconds?, durationSeconds?}. Default: the pad\'s.' },
  startTime: { type: 'number', description: 'Unix seconds when public trading opens (after now, within the pad\'s window). Default: at launch.' },
  deadlineSeconds: { type: 'number', description: 'Plan validity window in seconds (default 1200; raise for slow signing).' },
  extension: { type: 'object', additionalProperties: true, description: "Launch extension passed to the SDK verbatim, e.g. {preset:'sniper_tax',buyPips,sellPips,endSecs}, {preset:'decay_tax',…}, {preset:'pump_brake',…}. Default: none." },
  salt: { type: 'string', description: 'Explicit bytes32 salt (0x…). Default: derived deterministically from this exact launch intent, so a retry reads back the same token instead of launching twice. Pass your own for vanity pads.' },
  allowBankrPad: { type: 'boolean', description: "Attempt Bankr's pad 0 anyway (default false; the SDK cannot sign for it and will refuse with AUTHORIZATION_INVALID)." },
} as const

/** What the execute read-back hooks consult: the attempt ledger plus chain reads. */
export interface ExecuteHookDeps {
  ledger: ExecuteLedger
  opts: ChainOpts
  /** A fresh read client per check (no wallet). */
  getClient: () => LaunchClient
  /** The configured wallet's address, if any (launcher/account default). */
  getLauncher: () => Promise<`0x${string}` | undefined>
}

/**
 * Build the exactly-once read-back hooks for the four execute tools over
 * one ledger: settled attempts replay, in-flight attempts report unknown
 * (the body attaches on dispatch), and ledger misses fall through to
 * chain read-back where one exists — `proceed` only on proven absence,
 * `unknown` when the chain cannot answer. Exported for tests; `apply`
 * registers these lazily.
 */
export function createExecuteHooks(deps: ExecuteHookDeps): {
  checkLaunch: (input: unknown) => Promise<CheckDecision>
  checkRegisterPad: (input: unknown) => Promise<CheckDecision>
  checkClaim: (input: unknown) => Promise<CheckDecision>
  checkClaimAll: (input: unknown) => Promise<CheckDecision>
} {
  /** Ledger-only peek for tools with no chain read-back. `resolve` supplies
   * the defaulted account/operator the send path keys on (the guard sees
   * raw args, where the wallet default is still implicit). */
  const ledgerOnly = (resolve: (input: never) => Promise<string>, keyOf: (input: never, who: `0x${string}`) => string) =>
    async (input: unknown): Promise<CheckDecision> => {
      let key: string
      try {
        const who = await resolve(input as never)
        key = keyOf(input as never, who as `0x${string}`)
      } catch {
        return { kind: 'unknown' }
      }
      const hit = deps.ledger.peek(key)
      if (hit === undefined) return { kind: 'unknown' }
      return hit.kind === 'replay' ? { kind: 'replay', value: hit.value } : { kind: 'unknown' }
    }
  const resolveWho = async (who: string | undefined): Promise<string> => {
    if (who !== undefined) return who
    const resolved = await deps.getLauncher()
    if (resolved === undefined) throw new Error('no wallet account to key on')
    return resolved
  }
  const checkLaunch = async (input: unknown): Promise<CheckDecision> => {
    const args = input as LaunchArgs
    const launcher = args.launcher !== undefined
      ? (args.launcher as `0x${string}`)
      : await deps.getLauncher().catch(() => undefined)
    if (launcher === undefined) return { kind: 'unknown' }
    let key: string
    try {
      key = launchKeyFor(args, launcher, deps.opts)
    } catch {
      return { kind: 'unknown' } // invalid args: the send surfaces the real error
    }
    const hit = deps.ledger.peek(key)
    if (hit !== undefined) return hit.kind === 'replay' ? { kind: 'replay', value: hit.value } : { kind: 'unknown' }
    let verdict: Awaited<ReturnType<typeof verifyLaunch>>
    try {
      verdict = await verifyLaunch(deps.getClient(), deps.opts, args, launcher)
    } catch {
      return { kind: 'unknown' }
    }
    if (verdict.state === 'committed') return { kind: 'replay', value: verdict.value }
    if (verdict.state === 'absent') return { kind: 'proceed' }
    return { kind: 'unknown' }
  }
  const checkRegisterPad = ledgerOnly(
    async (input: RegisterPadArgs) => resolveWho(input.operator),
    (input, who) => registerPadKeyFor(input, who))
  const checkClaim = async (input: unknown): Promise<CheckDecision> => {
    const args = input as ClaimArgs
    const account = args.account !== undefined
      ? (args.account as `0x${string}`)
      : await deps.getLauncher().catch(() => undefined)
    if (account === undefined) return { kind: 'unknown' }
    let key: string
    try {
      key = claimKeyFor(args, account)
    } catch {
      return { kind: 'unknown' }
    }
    const hit = deps.ledger.peek(key)
    if (hit !== undefined) return hit.kind === 'replay' ? { kind: 'replay', value: hit.value } : { kind: 'unknown' }
    let verdict: Awaited<ReturnType<typeof verifyClaim>>
    try {
      verdict = await verifyClaim(deps.getClient(), (args.token as `0x${string}`), account)
    } catch {
      return { kind: 'unknown' }
    }
    if (verdict.state === 'committed') return { kind: 'replay', value: verdict.value }
    if (verdict.state === 'absent') return { kind: 'proceed' }
    return { kind: 'unknown' }
  }
  const checkClaimAll = ledgerOnly(
    async (input: { account?: string }) => resolveWho(input.account),
    (_input, who) => claimAllKeyFor(who))
  return { checkLaunch, checkRegisterPad, checkClaim, checkClaimAll }
}

/**
 * Register the Bankr launcher tools.
 * @param ctx - Plugin context carrying the tool registry (and, for execute
 *   tools, the wallet seam).
 * @param config - Validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const opts = resolveChainOpts(config)
  const getLauncher = async (): Promise<`0x${string}` | undefined> => {
    if (config.wallet === undefined || config.wallet.trim() === '') return undefined
    try {
      return await resolveWalletAddress(ctx, config.wallet)
    } catch {
      return undefined
    }
  }
  const readDeps = async () => ({
    client: createReadClient(opts),
    opts,
    launcher: await getLauncher(),
  })
  // Signing client is built per execute: reads never touch ctx.wallet, and
  // a missing wallet name fails only when an execute tool actually runs.
  // A fresh SDK client per call also keeps its used-salt set per attempt.
  const executeDeps = async () => {
    const walletName = requireWalletName(config)
    const { walletClient, account } = await createSigningWallet(ctx, walletName, opts)
    return {
      client: createExecuteClient(opts, walletClient),
      opts,
      wallet: walletClient,
      account,
    }
  }
  // Exactly-once: one attempt ledger per mount plus lazily registered
  // read-back hooks (mount-order-proof: each execute call hooks up when the
  // guard is present, and works unguarded otherwise).
  const ledger = new ExecuteLedger()
  const hooks = createExecuteHooks({
    ledger,
    opts,
    getClient: () => createReadClient(opts),
    getLauncher,
  })
  let hooked = false
  const hookDisposers: Array<() => void> = []
  function ensureHooks(): void {
    if (hooked) return
    const guard = ctx.reflect.get('exactlyOnce') as
      | { registerCheck?: (name: string, fn: (check: CheckContext) => Promise<CheckDecision>) => () => void }
      | undefined
    if (guard === null || guard === undefined || typeof guard.registerCheck !== 'function') return
    hookDisposers.push(
      guard.registerCheck('bankr_launch', check => hooks.checkLaunch(check.args)),
      guard.registerCheck('bankr_register_pad', check => hooks.checkRegisterPad(check.args)),
      guard.registerCheck('bankr_claim', check => hooks.checkClaim(check.args)),
      guard.registerCheck('bankr_claim_all', check => hooks.checkClaimAll(check.args)),
    )
    hooked = true
  }
  ctx.effect(() => () => {
    for (const dispose of hookDisposers.splice(0)) {
      try {
        dispose()
      } catch {}
    }
    hooked = false
  })

  // ── bankr_status (live reads) ──────────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_status',
    description:
      'Read the Bankr factory on the configured chain: paused/gated status, named quotes, the launchpad registration bond and levers, and — for a launchpadId (arg or config) — the pad\'s bound terms. Check before registering or launching: a gated chain launches only on Bankr\'s pad 0, which this SDK cannot use.',
    parameters: {
      launchpadId: { type: 'string', description: 'Launchpad id (decimal string) whose terms to read. Defaults to config launchpadId.' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => statusTool(await readDeps(), args as never),
    presentCall: () => ({ card: 'generic', title: 'Bankr status', kind: 'read' }),
  })))

  // ── bankr_plan (dry-run) ───────────────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_plan',
    description:
      'Dry-run a Bankr launch: validates every term against the pad\'s live ranges and returns the plan — predicted token and pool, the terms that will freeze, economics/volume split, approvals needed, gas estimate. Sends and signs nothing. Plans go stale (start tick is fixed in them): re-plan right before bankr_launch. Workflow: bankr_register_pad once → bankr_plan → bankr_launch.',
    parameters: launchShape as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => planTool(await readDeps(), args as never),
    presentCall: args => ({ card: 'generic', title: `Launch plan ${(args as unknown as { symbol: string }).symbol}`, kind: 'read' }),
  })))

  // ── bankr_launch (approve → simulate → send; signs via ctx.wallet) ──
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_launch',
    description:
      'Launch a token on Bankr\'s Uniswap v4 hook: one transaction creates the ERC-20 and its locked-liquidity pool. The SDK approves any ERC-20 dev buy, simulates, sends from the configured wallet, and parses the receipt. The wallet funds gas and any devBuyAmount. Needs an open launchpadId (yours from bankr_register_pad, or config) — pad 0 is Bankr-signed and refused. Retries of the same intent read back the committed token instead of launching twice.',
    parameters: launchShape as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const launchArgs = args as unknown as LaunchArgs
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const key = launchKeyFor(launchArgs, deps.account, opts)
      const { value: result, source } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => launchTool(deps, launchArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_launch timed out after ${ms}ms — the launch may have committed; `
            + 'retry and the attempt ledger resolves it before any re-send',
          ),
          verify: () => verifyLaunch(deps.client, opts, launchArgs, deps.account),
        })
      if (source !== 'ledger') {
        const row = result as { token?: string; symbol?: string; txHash?: string; launchpadId?: string }
        ctx.emit('bankr/launched', {
          chain: opts.chain,
          token: row?.token,
          symbol: row?.symbol ?? launchArgs.symbol,
          tx: row?.txHash,
          launchpadId: row?.launchpadId,
        })
      }
      return result
    },
    presentCall: args => ({ card: 'generic', title: `Bankr launch ${(args as unknown as { symbol: string }).symbol}`, kind: 'execute' }),
  })))

  // ── bankr_register_pad (bond → own open launchpad; signs) ──────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_register_pad',
    description:
      'Register your own open launchpad on Bankr\'s contracts: one transaction paying the registry bond (see bankr_status for the amount). The signing wallet becomes operator and, by default, sole payee (10000 bps of the pad share). Returns the new launchpadId — pass it to bankr_plan/bankr_launch or set config launchpadId. Required once per chain before launching (pad 0 is Bankr-signed).',
    parameters: {
      operator: { type: 'string', description: 'Pad operator (0x...). Default: the signing wallet, which also sends the registration.' },
      payees: { type: 'array', description: 'Pad payees [{address, shareBps}]: each wallet\'s bps of the pad\'s fee share. Default: the signing wallet at 10000.' },
      metadataUri: { type: 'string', description: 'Pad branding/metadata URI (inside the registry byte limit).' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const padArgs = args as unknown as RegisterPadArgs
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const operator = padArgs.operator === undefined ? deps.account : (padArgs.operator as `0x${string}`)
      const key = registerPadKeyFor(padArgs, operator)
      const { value: result, source } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => registerPadTool(deps, padArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_register_pad timed out after ${ms}ms — the registration may have committed; `
            + 'retry and the attempt ledger resolves it before any re-send (a fresh registration pays a second bond)',
          ),
        })
      if (source !== 'ledger') {
        const row = result as { launchpadId?: string; txHash?: string }
        ctx.emit('bankr/pad-registered', {
          chain: opts.chain,
          launchpadId: row?.launchpadId,
          tx: row?.txHash,
        })
      }
      return result
    },
    presentCall: () => ({ card: 'generic', title: 'Register Bankr launchpad', kind: 'execute' }),
  })))

  // ── bankr_launch_info (live reads) ─────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_launch_info',
    description:
      'Read one Bankr launch whole: pool/hook/pad/fees/buckets and fee recipients from chain, trading status, the account\'s claimable fee state (default account: the launch\'s first fee recipient), and Bankr\'s index entry (null until indexed). Use to verify a launch landed and to see what is claimable.',
    parameters: {
      token: { type: 'string', required: true, description: 'Token address (0x...).' },
      account: { type: 'string', description: 'Fee account to read claimable state for (0x...). Default: first fee recipient.' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => launchInfoTool(await readDeps(), args as never),
    presentCall: args => ({ card: 'generic', title: `Launch info ${(args as unknown as { token: string }).token}`, kind: 'read' }),
  })))

  // ── bankr_launches (index reads) ───────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_launches',
    description:
      'List launches from Bankr\'s public index on this chain, newest first (page with the returned cursor). Filter by launchpadId, launcher, builder slug, or a name/symbol/address search. On Ethereum/BNB launches are hidden by default — pass visibility:\'all\' there.',
    parameters: {
      launchpadId: { type: 'string', description: 'Only launches on this pad (decimal string).' },
      launcher: { type: 'string', description: 'Only launches by this launcher (0x...).' },
      builder: { type: 'string', description: 'Only launches attributed to this builder slug.' },
      q: { type: 'string', description: 'Case-insensitive part of name/symbol, or a whole token address.' },
      limit: { type: 'number', description: 'Page size 1-100 (default 20).' },
      cursor: { type: 'string', description: 'A previous page\'s nextCursor.' },
      visibility: { type: 'string', description: "'listed' (default) or 'all' (include hidden)." },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => launchesTool(await readDeps(), args as never),
    presentCall: () => ({ card: 'generic', title: 'Bankr launch index', kind: 'read' }),
  })))

  // ── bankr_claim (collect one launch's fees; signs) ─────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_claim',
    description:
      'Claim one launch\'s trading fees for the account (default: the signing wallet, the usual fee recipient): reads claimable state, sends the claim tx(s), returns hashes and the before-state. Use bankr_launch_info to see what is claimable first; never claim dust below gas.',
    parameters: {
      token: { type: 'string', required: true, description: 'Token address (0x...).' },
      account: { type: 'string', description: 'Fee account to claim for (0x...). Default: the signing wallet. Claims pay out to this account.' },
      side: { type: 'string', description: "'token' or 'quote' to claim one currency only; default both." },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const claimArgs = args as unknown as ClaimArgs
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const account = claimArgs.account === undefined ? deps.account : (claimArgs.account as `0x${string}`)
      const key = claimKeyFor(claimArgs, deps.account)
      const { value: result, source } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => claimTool(deps, claimArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_claim timed out after ${ms}ms — the claim may have committed; `
            + 'retry and the attempt ledger resolves it before any re-send',
          ),
          verify: () => verifyClaim(deps.client, (claimArgs.token as `0x${string}`), account),
        })
      if (source !== 'ledger') {
        const row = result as { token?: string; txHashes?: string[]; claimableQuoteBefore?: string; claimableTokenBefore?: string }
        ctx.emit('bankr/claimed', {
          chain: opts.chain,
          token: row?.token,
          tx: row?.txHashes?.[row.txHashes.length - 1],
          claimableTokenBefore: row?.claimableTokenBefore,
          claimableQuoteBefore: row?.claimableQuoteBefore,
        })
      }
      return result
    },
    presentCall: args => ({ card: 'generic', title: `Claim fees ${(args as unknown as { token: string }).token}`, kind: 'execute' }),
  })))

  // ── bankr_claim_all (collect everything owed; signs) ───────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bankr_claim_all',
    description:
      'Claim everything the account (default: the signing wallet) is owed on this chain — every launch\'s fees plus pull balances — per Bankr\'s account index, as an ordered tx batch with a plan. Available on live chains only (refused on forks).',
    parameters: {
      account: { type: 'string', description: 'Account to claim for (0x...). Default: the signing wallet. Payouts go to this account.' },
    } as never,
    output: { schema: { type: 'object', additionalProperties: true } as never, render: (_a, v) => renderJson(v) as never },
    execute: async (args: never): Promise<unknown> => {
      ensureHooks()
      const claimAllArgs = args as unknown as { account?: string }
      const walletName = requireWalletName(config)
      const deps = await executeDeps()
      const account = claimAllArgs.account === undefined ? deps.account : (claimAllArgs.account as `0x${string}`)
      const key = claimAllKeyFor(account)
      const { value: result } = await ledger.run(key,
        () => withWalletLane(ctx, walletName, () => claimAllTool(deps, claimAllArgs)),
        {
          timeoutMs: internals.executeTimeoutMs,
          onTimeout: (ms) => new Error(
            `dsh-bankr-launch: bankr_claim_all timed out after ${ms}ms — the claim may have committed; `
            + 'retry and the attempt ledger resolves it before any re-send',
          ),
        })
      return result
    },
    presentCall: () => ({ card: 'generic', title: 'Claim all Bankr fees', kind: 'execute' }),
  })))
}
