/**
 * Chain + RPC wiring for dsh-bankr-launch.
 *
 * Resolves the Bankr launch chain (by SDK name or EIP-155 chain id) and
 * builds `@bankr/launch-sdk` launch clients. The SDK ships the contract
 * addresses per chain — there is no factory config to supply any more.
 * Reads only in this module — no wallet, no signing.
 *
 * @module dsh-bankr-launch/chain
 */

import {
  CHAINS,
  LAUNCH_CHAINS,
  createLaunchClient,
  isLaunchChain,
  type LaunchChain,
  type LaunchClient,
} from '@bankr/launch-sdk'
import type { WalletClient } from 'viem'

export type { LaunchChain }

export interface ChainOpts {
  /** SDK chain name, e.g. 'base'. */
  chain: LaunchChain
  /** EIP-155 chain id for the chain above. */
  chainId: number
  /** RPC endpoint. SDK default (the chain's public RPC) when omitted;
   * required on Arc. */
  rpcUrl?: string
  /** Default launchpad for launches/plans that name none (decimal uint64). */
  launchpadId?: bigint
  /** Register each launch with Bankr's index at 5 confirmations (default true). */
  registerWithIndex: boolean
  /** Bankr API base URL override for the launch index (default api.bankr.bot). */
  apiUrl?: string
}

/** Production default: Base, where the stack's profiles run. */
export const DEFAULT_CHAIN: LaunchChain = 'base'

/**
 * Fork RPC override from the environment. `FORK_RPC` wins; plain `RPC`
 * (the stack's CLI convention) is the fallback. Empty counts as unset.
 * Note the SDK's contract addresses stay the chain's shipped record —
 * a fork client (`fork: true` + a custom record) is not wired here.
 */
export function forkEnv(): { rpcUrl?: string } {
  const rpcRaw = process.env.FORK_RPC ?? process.env.RPC
  const rpcUrl = rpcRaw !== undefined && rpcRaw.trim() !== '' ? rpcRaw : undefined
  return rpcUrl === undefined ? {} : { rpcUrl }
}

/** Parse a decimal-string launchpad id, or an actionable error. */
export function parseLaunchpadId(value: unknown, field: string): bigint {
  if (typeof value === 'bigint' && value >= 0n) return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim())
  throw new Error(`dsh-bankr-launch: ${field} must be a decimal-string uint64 launchpad id`)
}

/** Chain by EIP-155 id across the SDK's table, or undefined. */
export function chainById(chainId: number): LaunchChain | undefined {
  for (const chain of LAUNCH_CHAINS) {
    if (CHAINS[chain].chainId === chainId) return chain
  }
  return undefined
}

/**
 * Merge plugin config with the fork env override: env RPC > config >
 * built-in defaults. `chain` (SDK name) and `chainId` both name the
 * chain; giving both must agree.
 */
export function resolveChainOpts(config: {
  chain?: string
  chainId?: number
  rpcUrl?: string
  launchpadId?: string | number
  indexRegistration?: boolean
  apiUrl?: string
}): ChainOpts {
  let chain: LaunchChain | undefined
  if (config.chain !== undefined && config.chain.trim() !== '') {
    if (!isLaunchChain(config.chain)) {
      throw new Error(
        `dsh-bankr-launch: unsupported chain "${config.chain}" (known: ${LAUNCH_CHAINS.join(', ')})`,
      )
    }
    chain = config.chain
  }
  if (config.chainId !== undefined) {
    const byId = chainById(config.chainId)
    if (byId === undefined) {
      throw new Error(
        `dsh-bankr-launch: unsupported chainId ${config.chainId} (known: ${LAUNCH_CHAINS.map(c => `${CHAINS[c].chainId} ${c}`).join(', ')})`,
      )
    }
    if (chain !== undefined && chain !== byId) {
      throw new Error(`dsh-bankr-launch: chain "${chain}" disagrees with chainId ${config.chainId} (${byId})`)
    }
    chain = byId
  }
  const resolved: LaunchChain = chain ?? DEFAULT_CHAIN
  const env = forkEnv()
  const rpcUrl = env.rpcUrl
    ?? (config.rpcUrl !== undefined && config.rpcUrl.trim() !== '' ? config.rpcUrl : undefined)
  return {
    chain: resolved,
    chainId: CHAINS[resolved].chainId,
    ...(rpcUrl === undefined ? {} : { rpcUrl }),
    ...(config.launchpadId === undefined ? {} : { launchpadId: parseLaunchpadId(config.launchpadId, 'launchpadId') }),
    registerWithIndex: config.indexRegistration !== false,
    ...(config.apiUrl !== undefined && config.apiUrl.trim() !== '' ? { apiUrl: config.apiUrl } : {}),
  }
}

/** Launch client options shared by the read and execute builders. */
function clientOpts(opts: ChainOpts) {
  return {
    chain: opts.chain,
    ...(opts.rpcUrl === undefined ? {} : { rpcUrl: opts.rpcUrl }),
    api: opts.registerWithIndex
      ? (opts.apiUrl === undefined ? {} : { url: opts.apiUrl })
      : false as const,
  }
}

/** Read-only launch client: status, plans, launch info, index reads. */
export function createReadClient(opts: ChainOpts): LaunchClient {
  return createLaunchClient(clientOpts(opts))
}

/** Signing launch client: `launch()` sends from the bridged wallet account. */
export function createExecuteClient(opts: ChainOpts, walletClient: WalletClient): LaunchClient {
  return createLaunchClient({ ...clientOpts(opts), walletClient })
}
