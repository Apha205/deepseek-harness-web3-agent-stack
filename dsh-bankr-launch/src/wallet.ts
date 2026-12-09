/**
 * Wallet bridge for dsh-bankr-launch execute tools.
 *
 * Reuses the dsh-storage-synapse viem `toAccount` pattern (same bridge the
 * retired dsh-royalty-router used): the plugin holds no key material —
 * every signature is delegated per-operation to `ctx.wallet` (works with
 * both `ows` and `raw` providers), so rotation reaches the very next
 * operation without restart. No new custody code.
 *
 * Reads never touch this module except `resolveWalletAddress` (an address
 * lookup, no signing) to default a plan's launcher / a claim's account.
 *
 * @module dsh-bankr-launch/wallet
 */

import { CHAINS, type LaunchChain } from '@bankr/launch-sdk'
import { createWalletClient, http, type Account, type WalletClient } from 'viem'

/** The dsh-wallet seam shape this bridge needs (declared, not imported). */
interface WalletSeam {
  address: (name: string) => Promise<string>
  signMessage: (name: string, payload: string) => Promise<{ signature: string }>
  signTransaction: (name: string, serialized: string) => Promise<{ signature: string }>
  withLock?: (name: string, task: () => Promise<unknown>) => Promise<unknown>
}

function seam(ctx: unknown): WalletSeam {
  const walletSeam = (ctx as { wallet?: unknown }).wallet as WalletSeam | undefined
  if (!walletSeam?.address || typeof walletSeam.signTransaction !== 'function') {
    throw new Error(
      'dsh-bankr-launch: ctx.wallet not mounted or missing signTransaction '
      + '(execute tools need dsh-wallet + dsh-wallet-ethereum; reads work without them)',
    )
  }
  return walletSeam
}

/** Resolve a configured wallet's address (no signing). */
export async function resolveWalletAddress(ctx: unknown, walletName: string): Promise<`0x${string}`> {
  return (await seam(ctx).address(walletName)) as `0x${string}`
}

/** Build a viem Account delegating signing to one configured dsh-wallet. */
export async function createSigningAccount(ctx: unknown, walletName: string): Promise<Account> {
  const walletSeam = seam(ctx)
  const address = (await walletSeam.address(walletName)) as `0x${string}`
  const { toAccount } = await import('viem/accounts')
  return toAccount({
    address,
    async signMessage({ message }: { message: string | { raw: string | Uint8Array } }): Promise<`0x${string}`> {
      let payload: string
      if (typeof message === 'string') payload = message
      else if (typeof (message as { raw: unknown }).raw === 'string') payload = (message as { raw: string }).raw
      else if ((message as { raw: unknown }).raw instanceof Uint8Array) {
        payload = new TextDecoder().decode((message as { raw: Uint8Array }).raw)
      } else payload = String(message)
      const { signature } = await walletSeam.signMessage(walletName, payload)
      return signature as `0x${string}`
    },
    async signTransaction(transaction: never): Promise<`0x${string}`> {
      const { serializeTransaction } = await import('viem')
      const serialized = serializeTransaction(transaction)
      const { signature } = await walletSeam.signTransaction(walletName, serialized)
      return assembleSignedTransaction(transaction, signature as string)
    },
    async signTypedData(typedData: never): Promise<`0x${string}`> {
      const { hashTypedData } = await import('viem')
      const digest = hashTypedData(typedData as never) as `0x${string}`
      const { signature } = await walletSeam.signMessage(walletName, digest)
      return signature as `0x${string}`
    },
  } as never)
}

/**
 * Build the viem WalletClient `@bankr/launch-sdk`'s `launch()` expects:
 * our bridged account over the configured chain/RPC, plus the account
 * address the tools default their launcher/account to.
 */
export async function createSigningWallet(
  ctx: unknown,
  walletName: string,
  opts: { chain: LaunchChain; rpcUrl?: string },
): Promise<{ walletClient: WalletClient; account: `0x${string}` }> {
  const account = await createSigningAccount(ctx, walletName)
  const walletClient = createWalletClient({
    account,
    chain: CHAINS[opts.chain].viemChain,
    transport: http(opts.rpcUrl),
  })
  return { walletClient, account: account.address }
}

/**
 * Run one task in a named wallet's exclusive lane: approve → simulate →
 * send sequences wrapped here never interleave with another sender on the
 * same wallet (no shared-nonce races). Direct where the seam predates
 * `withLock`.
 */
export async function withWalletLane<T>(
  ctx: unknown,
  walletName: string,
  task: () => Promise<T>,
): Promise<T> {
  const walletSeam = (ctx as { wallet?: { withLock?: unknown } }).wallet
  if (walletSeam !== null && walletSeam !== undefined && typeof walletSeam.withLock === 'function') {
    return (await (walletSeam.withLock as (n: string, t: () => Promise<unknown>) => Promise<unknown>)(walletName, task)) as T
  }
  return await task()
}

/** Resolve which configured wallet signs, or fail with an actionable error. */
export function requireWalletName(config: { wallet?: string }): string {
  if (config.wallet === undefined || config.wallet.trim() === '') {
    throw new Error(
      "dsh-bankr-launch: execute tools need a 'wallet' in plugin config "
      + "(the dsh-wallet name that signs launches/claims); reads work without it",
    )
  }
  return config.wallet
}

/**
 * Normalize the provider-dependent `signTransaction` seam result into the
 * complete signed transaction viem expects callers to broadcast.
 *
 * The seam does not standardize this: the `raw` adapter returns a full
 * signed tx, while OWS returns a bare 65-byte RSV (`0x` + 130 hex chars).
 * A bare signature handed to `sendRawTransaction` fails node-side with
 * "invalid string length" — exactly what the first fork rehearsal hit —
 * so RSV input is combined with the unsigned transaction here. No new
 * custody code: the signature still comes per operation from `ctx.wallet`.
 */
export async function assembleSignedTransaction(
  transaction: unknown,
  signature: string,
): Promise<`0x${string}`> {
  if (typeof signature !== 'string') {
    throw new Error('dsh-bankr-launch: wallet seam returned a non-hex signature')
  }
  // OWS returns bare 65-byte RSV as 130 hex chars WITHOUT a 0x prefix;
  // other providers may return 0x-prefixed RSV or a full signed tx.
  const hex = signature.startsWith('0x') ? signature.slice(2) : signature
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length === 0) {
    throw new Error('dsh-bankr-launch: wallet seam returned a non-hex signature')
  }
  if (hex.length !== 130) return `0x${hex}` as `0x${string}`
  const { serializeTransaction } = await import('viem')
  const v = parseInt(hex.slice(128, 130), 16)
  if (!Number.isInteger(v) || v > 28) {
    throw new Error('dsh-bankr-launch: wallet seam returned a malformed RSV signature')
  }
  return serializeTransaction(transaction as never, {
    r: `0x${hex.slice(0, 64)}`,
    s: `0x${hex.slice(64, 128)}`,
    yParity: v >= 27 ? v - 27 : v,
  } as never) as `0x${string}`
}
