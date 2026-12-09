/**
 * Offline seam proofs for dsh-bankr-launch tool logic.
 *
 * No network, no harness: exercises chain resolution, launch-input
 * translation/validation, JSON safety, the wallet-bridge signature
 * assembly, and the tools over a stubbed `@bankr/launch-sdk` client
 * (status, plan, launch info, index, pad registration, claim). Live-path
 * proofs are the SDK's own suite (launch-sdk/test).
 */

import { afterEach, describe, expect, it } from 'vitest'
import { createPublicClient, custom, encodeAbiParameters } from 'viem'
import {
  big,
  buildLaunchInput,
  claimTool,
  jsonSafe,
  launchesTool,
  launchInfoTool,
  num,
  planTool,
  registerPadTool,
  statusTool,
} from '../src/tools.ts'
import { resolveChainOpts } from '../src/chain.ts'
import { assembleSignedTransaction } from '../src/wallet.ts'

const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const TOKEN = '0x2222222222222222222222222222222222222222'

function baseOpts() {
  return resolveChainOpts({ chain: 'base', launchpadId: '7' })
}

function launchArgs(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Test Token',
    symbol: 'TT',
    ...overrides,
  }
}

afterEach(() => {
  delete process.env.FORK_RPC
  delete process.env.RPC
})

describe('resolveChainOpts', () => {
  it('resolves by SDK name, by chain id, and defaults to base', () => {
    expect(resolveChainOpts({ chain: 'arbitrum' }).chain).toBe('arbitrum')
    expect(resolveChainOpts({ chainId: 42161 }).chain).toBe('arbitrum')
    expect(resolveChainOpts({}).chain).toBe('base')
    expect(resolveChainOpts({}).chainId).toBe(8453)
  })

  it('rejects disagreements and unknown chains', () => {
    expect(() => resolveChainOpts({ chain: 'base', chainId: 42161 })).toThrow('disagrees')
    expect(() => resolveChainOpts({ chain: 'solana' })).toThrow('unsupported chain')
    expect(() => resolveChainOpts({ chainId: 999 })).toThrow('unsupported chainId 999')
  })

  it('parses launchpadId and lets FORK_RPC win', () => {
    expect(resolveChainOpts({ launchpadId: '12' }).launchpadId).toBe(12n)
    expect(() => resolveChainOpts({ launchpadId: '-1' })).toThrow('launchpadId')
    process.env.FORK_RPC = 'http://127.0.0.1:8545'
    expect(resolveChainOpts({ rpcUrl: 'https://mainnet.base.org' }).rpcUrl).toBe('http://127.0.0.1:8545')
    expect(resolveChainOpts({ chain: 'base', indexRegistration: false }).registerWithIndex).toBe(false)
  })
})

describe('buildLaunchInput', () => {
  it('defaults launchpad from config and launcher from the wallet', () => {
    const input = buildLaunchInput(launchArgs() as never, ACCOUNT as never, baseOpts()) as unknown as Record<string, unknown>
    expect(input.launchpadId).toBe(7n)
    expect(input.launcher).toBe(ACCOUNT)
    expect(input.salt).toBeUndefined() // plans mine their own unless asked
  })

  it('refuses with no pad and refuses pad 0 without the override', () => {
    const noPad = resolveChainOpts({ chain: 'base' })
    expect(() => buildLaunchInput(launchArgs() as never, ACCOUNT as never, noPad)).toThrow('no launchpadId')
    expect(() => buildLaunchInput(launchArgs({ launchpadId: '0' }) as never, ACCOUNT as never, baseOpts()))
      .toThrow("launchpadId 0 is Bankr's own pad")
    const forced = buildLaunchInput(launchArgs({ launchpadId: '0', allowBankrPad: true }) as never, ACCOUNT as never, baseOpts()) as unknown as { launchpadId: bigint }
    expect(forced.launchpadId).toBe(0n)
  })

  it('translates decimal-string bigints and rejects lossy numbers', () => {
    const input = buildLaunchInput(launchArgs({
      devBuyAmount: '1000000000000000',
      startFdv: '2500000000',
      supply: '1000000000000000000000',
    }) as never, ACCOUNT as never, baseOpts()) as unknown as { devBuy: { amount: bigint }; startFdv: bigint; supply: bigint }
    expect(input.devBuy.amount).toBe(1000000000000000n)
    expect(input.startFdv).toBe(2500000000n)
    expect(input.supply).toBe(1000000000000000000000n)
    expect(() => buildLaunchInput(launchArgs({ devBuyAmount: 1e21 }) as never, ACCOUNT as never, baseOpts()))
      .toThrow('decimal-string integer')
  })

  it('validates fee splits and exclusivity', () => {
    expect(() => buildLaunchInput(launchArgs({
      feeRecipients: [{ address: ACCOUNT, shareBps: 5000 }],
    }) as never, ACCOUNT as never, baseOpts())).toThrow('must total 10000')
    expect(() => buildLaunchInput(launchArgs({
      feeRecipient: ACCOUNT,
      feeRecipients: [{ address: ACCOUNT, shareBps: 10000 }],
    }) as never, ACCOUNT as never, baseOpts())).toThrow('not both')
    expect(() => buildLaunchInput(launchArgs({
      curveName: 'degen', curve: { bands: [] },
    }) as never, ACCOUNT as never, baseOpts())).toThrow('not both')
  })

  it('derives a deterministic salt per canonical intent', () => {
    const a = buildLaunchInput(launchArgs() as never, ACCOUNT as never, baseOpts(), { deterministicSalt: true }) as unknown as { salt: string }
    const b = buildLaunchInput(launchArgs() as never, ACCOUNT as never, baseOpts(), { deterministicSalt: true }) as unknown as { salt: string }
    const c = buildLaunchInput(launchArgs({ symbol: 'OTHER' }) as never, ACCOUNT as never, baseOpts(), { deterministicSalt: true }) as unknown as { salt: string }
    expect(a.salt).toBe(b.salt)
    expect(a.salt).toMatch(/^0x[0-9a-f]{64}$/)
    expect(c.salt).not.toBe(a.salt)
  })

  it('accepts an explicit salt and rejects malformed ones', () => {
    const salt = `0x${'ab'.repeat(32)}`
    const input = buildLaunchInput(launchArgs({ salt }) as never, ACCOUNT as never, baseOpts(), { deterministicSalt: true }) as unknown as { salt: string }
    expect(input.salt).toBe(salt)
    expect(() => buildLaunchInput(launchArgs({ salt: '0x1234' }) as never, ACCOUNT as never, baseOpts()))
      .toThrow('bytes32')
  })

  it('passes quote symbols through and validates addresses', () => {
    const input = buildLaunchInput(launchArgs({ quote: 'USDC' }) as never, ACCOUNT as never, baseOpts()) as unknown as { quote: string }
    expect(input.quote).toBe('USDC')
    expect(() => buildLaunchInput(launchArgs({ feeRecipient: 'nope' }) as never, ACCOUNT as never, baseOpts()))
      .toThrow('feeRecipient must be a 0x-prefixed 20-byte address')
  })
})

describe('input validation helpers', () => {
  it('accepts quoted-or-plain numbers both ways (no caller trap)', () => {
    expect(num(1500, 'x')).toBe(1500)
    expect(num('1500', 'x')).toBe(1500)
    expect(() => num('12.5', 'fee')).toThrow('must be a number')
    expect(() => num('abc', 'fee')).toThrow('must be a number')
    expect(big(1000, 'curveMint')).toBe(1000n)
    expect(big('1000', 'curveMint')).toBe(1000n)
    expect(() => big(1e21, 'curveMint')).toThrow('decimal-string integer')
    expect(() => big('12.5', 'amountIn')).toThrow('decimal-string integer')
  })

  it('renders nested bigints as decimal strings and guards Infinity', () => {
    expect(jsonSafe({ a: 10n, b: [1n, { c: 2n }], d: Infinity, e: 'x' }))
      .toEqual({ a: '10', b: ['1', { c: '2' }], d: 'infinity', e: 'x' })
    expect(jsonSafe({ a: 1, b: undefined, c: { d: undefined, e: 2 } }))
      .toEqual({ a: 1, c: { e: 2 } })
    expect(jsonSafe([1, undefined, 2])).toEqual([1, null, 2])
  })
})

/** A viem public client over a fake transport: instant receipts, and an
 * eth_call that answers ERC-20 `name()` with the given string. */
function fakePublicClient(name: string) {
  const receipt = {
    transactionHash: `0x${'cd'.repeat(32)}`,
    transactionIndex: '0x0',
    blockHash: `0x${'ef'.repeat(32)}`,
    blockNumber: '0x10',
    from: ACCOUNT,
    to: '0x1111111111111111111111111111111111111111',
    cumulativeGasUsed: '0x5208',
    gasUsed: '0x5208',
    contractAddress: null,
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    effectiveGasPrice: '0x1',
    type: '0x2',
  }
  return createPublicClient({
    transport: custom({ request: async ({ method }: { method: string }) => {
      if (method === 'eth_getTransactionReceipt') return receipt
      if (method === 'eth_blockNumber') return '0x10'
      if (method === 'eth_call') return encodeAbiParameters([{ type: 'string' }], [name])
      throw new Error(`unexpected method ${method}`)
    } }),
  })
}

function stubClient(overrides: Record<string, unknown> = {}) {
  return {
    status: async () => ({ deployed: true, fork: false, paused: false, gated: false }),
    contracts: () => ({
      settings: {
        levers: async () => ({ registrationBondWei: 10000000000000000n }),
        pad: async (id: bigint) => ({ id: id.toString(), atLaunch: { knobs: {} } }),
      },
      launchpads: {
        register: async (input: unknown) => ({
          to: '0x1111111111111111111111111111111111111111',
          data: '0x1234',
          value: 10000000000000000n,
          input,
        }),
        launchpadIdFromReceipt: () => 7n,
      },
    }),
    plan: async (input: unknown) => ({ predictedToken: TOKEN, poolId: `0x${'22'.repeat(32)}`, launchpadId: 7n, input }),
    launchInfo: async () => ({ token: TOKEN, launchpadId: 7n }),
    tradingStatus: async () => ({ token: TOKEN, started: true }),
    fees: {
      get: async () => ({ token: TOKEN, claimableToken: 5n, claimableQuote: 7n }),
      buildClaim: async () => [{ to: '0x1111111111111111111111111111111111111111', data: '0x1234', value: 0n }],
      buildClaimAll: async () => ({ txs: [{ to: '0x1111111111111111111111111111111111111111', data: '0x1234', value: 0n }], plan: { steps: [] } }),
    },
    index: {
      launch: async () => ({ tokenAddress: TOKEN, symbol: 'TT' }),
      launches: async (query: unknown) => ({ launches: [], nextCursor: null, query }),
    },
    publicClient: fakePublicClient('Test Token'),
    ...overrides,
  }
}

function readDeps(client: unknown) {
  return { client: client as never, opts: baseOpts(), launcher: ACCOUNT as never }
}

function executeDeps(client: unknown) {
  return {
    client: client as never,
    opts: baseOpts(),
    launcher: ACCOUNT as never,
    account: ACCOUNT as never,
    wallet: { sendTransaction: async () => `0x${'ab'.repeat(32)}` } as never,
  }
}

describe('statusTool (stubbed client)', () => {
  it('reports status, bond, quotes and pad terms', async () => {
    const res = await statusTool(readDeps(stubClient()), { launchpadId: '7' }) as {
      chain: string; status: { gated: boolean }; registrationBondWei: string; pad: { id: string }
    }
    expect(res.chain).toBe('base')
    expect(res.status.gated).toBe(false)
    expect(res.registrationBondWei).toBe('10000000000000000')
    expect(res.pad.id).toBe('7')
  })

  it('refuses unknown chains at plan time via opts', async () => {
    await expect(planTool(readDeps(stubClient()), launchArgs({ launchpadId: '0' }) as never))
      .rejects.toThrow("launchpadId 0 is Bankr's own pad")
  })
})

describe('planTool / launchInfoTool / launchesTool (stubbed client)', () => {
  it('plans through the stub and predicts the token', async () => {
    const res = await planTool(readDeps(stubClient()), launchArgs() as never) as { predictedToken: string; launchpadId: string }
    expect(res.predictedToken).toBe(TOKEN)
    expect(res.launchpadId).toBe('7') // bigint rendered decimal-string
  })

  it('needs a launcher when none is configured', async () => {
    const deps = { client: stubClient() as never, opts: baseOpts(), launcher: undefined }
    await expect(planTool(deps, launchArgs() as never)).rejects.toThrow('needs a launcher')
  })

  it('reads launch info whole, and null for strangers', async () => {
    const res = await launchInfoTool(readDeps(stubClient()), { token: TOKEN }) as { info: { token: string }; fees: { claimableQuote: string } }
    expect(res.info.token).toBe(TOKEN)
    expect(res.fees.claimableQuote).toBe('7')
    const stranger = await launchInfoTool(
      readDeps(stubClient({ launchInfo: async () => null })),
      { token: TOKEN },
    ) as { info: null }
    expect(stranger.info).toBeNull()
  })

  it('forwards index queries with clamped limit', async () => {
    const res = await launchesTool(readDeps(stubClient()), { launchpadId: '7', limit: 500 }) as { query: { launchpad: string; limit: number } }
    expect(res.query.launchpad).toBe('7')
    expect(res.query.limit).toBe(100)
    await expect(launchesTool(readDeps(stubClient()), { visibility: 'everything' })).rejects.toThrow('visibility')
  })
})

describe('registerPadTool / claimTool (stubbed client)', () => {
  it('registers a pad and returns its id', async () => {
    const res = await registerPadTool(executeDeps(stubClient()), {}) as { launchpadId: string; bondWei: string }
    expect(res.launchpadId).toBe('7')
    expect(res.bondWei).toBe('10000000000000000')
  })

  it('refuses registration while paused or gated', async () => {
    const gated = stubClient({ status: async () => ({ deployed: true, fork: false, paused: false, gated: true }) })
    await expect(registerPadTool(executeDeps(gated), {})).rejects.toThrow('gated')
    const paused = stubClient({ status: async () => ({ deployed: true, fork: false, paused: true, gated: false }) })
    await expect(registerPadTool(executeDeps(paused), {})).rejects.toThrow('paused')
  })

  it('claims fees and reports before-state + hashes', async () => {
    const res = await claimTool(executeDeps(stubClient()), { token: TOKEN }) as {
      claimableTokenBefore: string; txHashes: string[]
    }
    expect(res.claimableTokenBefore).toBe('5')
    expect(res.txHashes).toEqual([`0x${'cd'.repeat(32)}`])
    await expect(claimTool(executeDeps(stubClient()), { token: 'nope' })).rejects.toThrow('address')
  })
})

describe('assembleSignedTransaction (offline, local secp256k1 only)', () => {
  it('combines a bare RSV into a signed tx recovering the signer; passes full txs through', async () => {
    const { keccak256, serializeTransaction } = await import('viem')
    const { privateKeyToAccount } = await import('viem/accounts')
    // Well-known Anvil default key #0 (public, worthless, fork-only).
    const account = privateKeyToAccount(
      '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    )
    const unsigned = {
      chainId: 8453,
      to: '0x1111111111111111111111111111111111111111',
      value: 100n,
      nonce: 7,
      gas: 100000n,
      maxFeePerGas: 1000000000n,
      maxPriorityFeePerGas: 1000000000n,
      type: 'eip1559',
      data: '0x1234',
    } as const
    // What OWS returns for the same payload: bare 65-byte RSV.
    const digest = keccak256(serializeTransaction(unsigned as never))
    const rsv = await account.sign({ hash: digest })
    expect(rsv.length).toBe(132)
    const native = await account.signTransaction(unsigned as never)
    const assembled = await assembleSignedTransaction(unsigned, rsv)
    expect(assembled).toBe(native)
    const { recoverAddress } = await import('viem')
    await expect(recoverAddress({ hash: digest, signature: rsv as never })).resolves.toBe(account.address)
    // OWS shape: bare 65-byte RSV as 130 prefix-less hex chars.
    const assembledBare = await assembleSignedTransaction(unsigned, rsv.slice(2))
    expect(assembledBare).toBe(native)
    // Raw-provider shape (already-signed tx) passes through untouched.
    const signed = await account.signTransaction(unsigned as never)
    await expect(assembleSignedTransaction(unsigned, signed)).resolves.toBe(signed)
    // 130 hex chars with an impossible v byte are rejected, not broadcast.
    await expect(assembleSignedTransaction(unsigned, `${rsv.slice(0, 130)}ff`)).rejects.toThrow('malformed RSV')
    await expect(assembleSignedTransaction(unsigned, 'not-hex')).rejects.toThrow('non-hex signature')
  })
})

describe('profile wiring', () => {
  it('docker + native profiles carry the bankr-launch row on Base with the agent wallet', async () => {
    const { readFile } = await import('node:fs/promises')
    for (const file of ['./docker/profile.patch.yml', './docker/mausbot/profile.acp.patch.yml', './native/herald.patch.yml']) {
      const yml = await readFile(file, 'utf8')
      expect(yml, file).toMatch(/- id: bankr-launch\n {2}config:\n {4}chain: base\n {4}chainId: 8453\n {4}rpcUrl: https:\/\/mainnet\.base\.org\n {4}wallet: agent/)
      expect(yml, file).not.toContain('royalty-router')
    }
  })
})
