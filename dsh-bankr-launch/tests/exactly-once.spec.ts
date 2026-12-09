/**
 * Exactly-once proofs for dsh-bankr-launch execute tools.
 *
 * No network, no harness: the attempt ledger (`ExecuteLedger`) runs against
 * injected send/verify callbacks, the commit-point read-backs
 * (`verifyLaunch`/`verifyClaim`) run against a stubbed SDK client, and the
 * hook factory (`createExecuteHooks`) runs over both.
 */

import { describe, expect, it } from 'vitest'
import { createPublicClient, custom, encodeAbiParameters } from 'viem'
import { createExecuteHooks } from '../src/index.ts'
import { resolveChainOpts } from '../src/chain.ts'
import { withWalletLane } from '../src/wallet.ts'
import {
  claimAllKeyFor,
  claimKeyFor,
  ExecuteLedger,
  launchKeyFor,
  registerPadKeyFor,
  verifyClaim,
  verifyLaunch,
} from '../src/tools.ts'

const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const TOKEN = '0x2222222222222222222222222222222222222222'

function opts() {
  return resolveChainOpts({ chain: 'base', launchpadId: '7' })
}

function launchArgs(overrides: Record<string, unknown> = {}) {
  return { name: 'Test Token', symbol: 'TT', ...overrides }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type AnyVerify = () => Promise<
  | { state: 'committed'; value: any }
  | { state: 'absent' }
  | { state: 'unreadable' }
>

function runOpts(overrides: { timeoutMs?: number; verify?: AnyVerify } = {}) {
  return {
    timeoutMs: 1_000,
    onTimeout: (ms: number) => new Error(`timed out after ${ms}ms`),
    ...overrides,
  }
}

describe('attempt keys', () => {
  it('launch keys are the deterministic salt: stable per intent, shades every field', () => {
    const o = opts()
    expect(launchKeyFor(launchArgs() as never, ACCOUNT as never, o))
      .toBe(launchKeyFor(launchArgs() as never, ACCOUNT as never, o))
    expect(launchKeyFor(launchArgs({ symbol: 'OTHER' }) as never, ACCOUNT as never, o))
      .not.toBe(launchKeyFor(launchArgs() as never, ACCOUNT as never, o))
    expect(launchKeyFor(launchArgs({ devBuyAmount: '1000' }) as never, ACCOUNT as never, o))
      .not.toBe(launchKeyFor(launchArgs() as never, ACCOUNT as never, o))
    expect(() => launchKeyFor(launchArgs({ launchpadId: '0' }) as never, ACCOUNT as never, o))
      .toThrow("launchpadId 0 is Bankr's own pad")
  })

  it('claim/claim-all/pad keys normalize addresses and shade fields', () => {
    expect(claimKeyFor({ token: TOKEN }, ACCOUNT as never))
      .toBe(claimKeyFor({ token: TOKEN.toLowerCase(), side: 'both' }, ACCOUNT.toLowerCase() as never))
    expect(claimKeyFor({ token: TOKEN }, ACCOUNT as never))
      .not.toBe(claimKeyFor({ token: TOKEN, side: 'quote' }, ACCOUNT as never))
    expect(claimAllKeyFor(ACCOUNT as never)).toBe(claimAllKeyFor(ACCOUNT.toLowerCase() as never))
    expect(registerPadKeyFor({}, ACCOUNT as never)).toBe(registerPadKeyFor({}, ACCOUNT as never))
    expect(registerPadKeyFor({ payees: [{ address: ACCOUNT, shareBps: 5000 }] }, ACCOUNT as never))
      .not.toBe(registerPadKeyFor({}, ACCOUNT as never))
    expect(() => claimKeyFor({ token: 'nope' }, ACCOUNT as never)).toThrow('address')
  })
})

describe('ExecuteLedger', () => {
  it('sends once and replays settled runs', async () => {
    const ledger = new ExecuteLedger()
    let sends = 0
    const send = async () => {
      sends += 1
      return { hash: '0xabc' }
    }
    const first = await ledger.run('k', send, runOpts())
    expect(first).toEqual({ value: { hash: '0xabc' }, source: 'sent' })
    const second = await ledger.run('k', send, runOpts())
    expect(second).toEqual({ value: { hash: '0xabc' }, source: 'ledger' })
    expect(sends).toBe(1)
    expect(ledger.peek('k')).toEqual({ kind: 'replay', value: { hash: '0xabc' } })
    expect(ledger.peek('missing')).toBeUndefined()
  })

  it('concurrent runs attach to one send', async () => {
    const ledger = new ExecuteLedger()
    let sends = 0
    const gate = deferred<string>()
    const send = async () => {
      sends += 1
      return gate.promise
    }
    const first = ledger.run('k', send, runOpts())
    const second = ledger.run('k', send, runOpts())
    expect(ledger.peek('k')).toEqual({ kind: 'unknown' }) // in flight
    gate.resolve('v')
    await expect(first).resolves.toEqual({ value: 'v', source: 'sent' })
    await expect(second).resolves.toEqual({ value: 'v', source: 'ledger' })
    expect(sends).toBe(1)
  })

  it('a timeout leaves the send live; the retry finds the late result', async () => {
    const ledger = new ExecuteLedger()
    let sends = 0
    const send = async () => {
      sends += 1
      await new Promise(done => setTimeout(done, 60))
      return 'late'
    }
    await expect(ledger.run('k', send, runOpts({ timeoutMs: 20 }))).rejects.toThrow('timed out after 20ms')
    await new Promise(done => setTimeout(done, 100)) // the raced send settles late
    await expect(ledger.run('k', send, runOpts())).resolves.toEqual({ value: 'late', source: 'ledger' })
    expect(sends).toBe(1)
  })

  it('a failed send retries instead of replaying', async () => {
    const ledger = new ExecuteLedger()
    let sends = 0
    const send = async () => {
      sends += 1
      if (sends === 1) throw new Error('reverted')
      return 'ok'
    }
    await expect(ledger.run('k', send, runOpts())).rejects.toThrow('reverted')
    expect(ledger.peek('k')).toBeUndefined()
    await expect(ledger.run('k', send, runOpts())).resolves.toEqual({ value: 'ok', source: 'sent' })
    expect(sends).toBe(2)
  })

  it('a synchronously throwing send rejects and stays retryable', async () => {
    const ledger = new ExecuteLedger()
    let sends = 0
    const send = () => {
      sends += 1
      if (sends === 1) throw new Error('invalid intent')
      return Promise.resolve('ok')
    }
    await expect(ledger.run('k', send, runOpts())).rejects.toThrow('invalid intent')
    await expect(ledger.run('k', send, runOpts())).resolves.toEqual({ value: 'ok', source: 'sent' })
    expect(sends).toBe(2)
  })

  it('verify-committed short-circuits without sending', async () => {
    const ledger = new ExecuteLedger()
    let sends = 0
    const run = () => ledger.run('k', async () => {
      sends += 1
      return 'sent-value'
    }, runOpts({ verify: async () => ({ state: 'committed', value: 'chain-value' }) }))
    await expect(run()).resolves.toEqual({ value: 'chain-value', source: 'verified' })
    expect(sends).toBe(0)
    await expect(run()).resolves.toEqual({ value: 'chain-value', source: 'ledger' })
    expect(sends).toBe(0)
  })

  it('verify-absent, verify-unreadable, and verify-throws all fall through to the send', async () => {
    for (const verify of [
      async () => ({ state: 'absent' as const }),
      async () => ({ state: 'unreadable' as const }),
      async () => { throw new Error('rpc down') },
    ]) {
      const ledger = new ExecuteLedger()
      let sends = 0
      const result = await ledger.run('k', async () => {
        sends += 1
        return 'sent-value'
      }, runOpts({ verify }))
      expect(result).toEqual({ value: 'sent-value', source: 'sent' })
      expect(sends).toBe(1)
    }
  })
})

describe('withWalletLane', () => {
  it('serializes through withLock when the seam provides it', async () => {
    const lanes: string[] = []
    const ctx = { wallet: { withLock: async (name: string, task: () => Promise<string>) => {
      lanes.push(name)
      return task()
    } } }
    await expect(withWalletLane(ctx, 'agent', async () => 'v')).resolves.toBe('v')
    expect(lanes).toEqual(['agent'])
  })

  it('runs direct where the seam predates withLock', async () => {
    await expect(withWalletLane({ wallet: {} }, 'agent', async () => 'v')).resolves.toBe('v')
    await expect(withWalletLane({}, 'agent', async () => 'v')).resolves.toBe('v')
  })
})

/** Fake public client whose eth_call answers ERC-20 `name()`. */
function fakePublicClient(name: string | Error) {
  return createPublicClient({
    transport: custom({ request: async ({ method }: { method: string }) => {
      if (method === 'eth_call') {
        if (name instanceof Error) throw name
        return encodeAbiParameters([{ type: 'string' }], [name])
      }
      throw new Error(`unexpected method ${method}`)
    } }),
  })
}

function stubLaunchClient(impl: { info?: unknown | Error; planThrows?: boolean; name?: string | Error }) {
  return {
    plan: async () => {
      if (impl.planThrows) throw new Error('rpc down')
      return { predictedToken: TOKEN, poolId: `0x${'22'.repeat(32)}`, launchpadId: 7n }
    },
    launchInfo: async () => {
      if (impl.info instanceof Error) throw impl.info
      return impl.info ?? null
    },
    publicClient: fakePublicClient(impl.name ?? 'Test Token'),
  }
}

describe('verifyLaunch (stubbed client)', () => {
  it('predicted token + launchInfo + name match proves OUR launch', async () => {
    const verdict = await verifyLaunch(
      stubLaunchClient({ info: { token: TOKEN } }) as never,
      opts(),
      launchArgs() as never,
      ACCOUNT as never,
    )
    expect(verdict.state).toBe('committed')
    const value = (verdict as { state: 'committed'; value: Record<string, string> }).value
    expect(value['token']).toBe(TOKEN)
    expect(value['poolId']).toMatch(/^0x[0-9a-f]{64}$/)
    expect(value['txHash']).toContain('unknown:verified-on-chain')
    expect(value['launchpadId']).toBe('7')
  })

  it('no launch at the predicted address reads absent; unreadable reads unreadable', async () => {
    await expect(verifyLaunch(stubLaunchClient({ info: null }) as never, opts(), launchArgs() as never, ACCOUNT as never))
      .resolves.toEqual({ state: 'absent' })
    await expect(verifyLaunch(stubLaunchClient({ planThrows: true }) as never, opts(), launchArgs() as never, ACCOUNT as never))
      .resolves.toEqual({ state: 'unreadable' })
    await expect(verifyLaunch(stubLaunchClient({ info: new Error('down') }) as never, opts(), launchArgs() as never, ACCOUNT as never))
      .resolves.toEqual({ state: 'unreadable' })
  })

  it("a name mismatch at the predicted address reads absent, never committed", async () => {
    await expect(verifyLaunch(
      stubLaunchClient({ info: { token: TOKEN }, name: 'Someone Else' }) as never,
      opts(), launchArgs() as never, ACCOUNT as never,
    )).resolves.toEqual({ state: 'absent' })
  })

  it('invalid args read unreadable (the send surfaces the real error)', async () => {
    await expect(verifyLaunch(
      stubLaunchClient({ info: { token: TOKEN } }) as never,
      opts(), { symbol: 'X' } as never, ACCOUNT as never,
    )).resolves.toEqual({ state: 'unreadable' })
  })
})

describe('verifyClaim (stubbed client)', () => {
  function stubFees(impl: { token?: bigint; quote?: bigint } | Error) {
    return {
      fees: {
        get: async () => {
          if (impl instanceof Error) throw impl
          return { claimableToken: impl.token ?? 0n, claimableQuote: impl.quote ?? 0n }
        },
      },
    }
  }

  it('nothing claimable proves the claim (committed, honest marker)', async () => {
    const verdict = await verifyClaim(stubFees({ token: 0n, quote: 0n }) as never, TOKEN as never, ACCOUNT as never)
    expect(verdict.state).toBe('committed')
    expect((verdict as { state: 'committed'; value: { txHash: string } }).value)
      .toEqual({ token: TOKEN, account: ACCOUNT, txHash: `unknown:verified-by-fee-state:${TOKEN}` })
  })

  it('still-claimable reads absent; unreadable reads unreadable', async () => {
    await expect(verifyClaim(stubFees({ quote: 5n }) as never, TOKEN as never, ACCOUNT as never))
      .resolves.toEqual({ state: 'absent' })
    await expect(verifyClaim(stubFees(new Error('rpc down')) as never, TOKEN as never, ACCOUNT as never))
      .resolves.toEqual({ state: 'unreadable' })
  })
})

describe('createExecuteHooks', () => {
  function hooksWith(client: unknown, ledger = new ExecuteLedger()) {
    return {
      ledger,
      hooks: createExecuteHooks({
        ledger,
        opts: opts(),
        getClient: () => client as never,
        getLauncher: async () => ACCOUNT as never,
      }),
    }
  }

  it('checkLaunch replays settled, holds unknown in flight, verifies misses', async () => {
    const { hooks } = hooksWith(stubLaunchClient({ info: { token: TOKEN } }))
    const replay = await hooks.checkLaunch(launchArgs())
    expect(replay.kind).toBe('replay')

    const ledger2 = new ExecuteLedger()
    await ledger2.run(launchKeyFor(launchArgs() as never, ACCOUNT as never, opts()), async () => ({ txHash: '0x1' }), runOpts())
    const hooks2 = hooksWith({}, ledger2).hooks
    await expect(hooks2.checkLaunch(launchArgs())).resolves.toEqual({ kind: 'replay', value: { txHash: '0x1' } })

    const ledger3 = new ExecuteLedger()
    const gate = deferred<string>()
    const pending = ledger3.run(launchKeyFor(launchArgs() as never, ACCOUNT as never, opts()), () => gate.promise, runOpts())
    const hooks3 = hooksWith({}, ledger3).hooks
    await expect(hooks3.checkLaunch(launchArgs())).resolves.toEqual({ kind: 'unknown' })
    gate.resolve('v')
    await pending
  })

  it('checkLaunch proceeds on proven absence, holds unknown when unreadable', async () => {
    const absent = hooksWith(stubLaunchClient({ info: null }))
    await expect(absent.hooks.checkLaunch(launchArgs())).resolves.toEqual({ kind: 'proceed' })
    const down = hooksWith(stubLaunchClient({ planThrows: true }))
    await expect(down.hooks.checkLaunch(launchArgs())).resolves.toEqual({ kind: 'unknown' })
    await expect(down.hooks.checkLaunch({ nope: true })).resolves.toEqual({ kind: 'unknown' })
  })

  it('checkClaim replays claimed tokens and proceeds when claimable', async () => {
    const claimed = hooksWith({
      fees: { get: async () => ({ claimableToken: 0n, claimableQuote: 0n }) },
    })
    const replay = await claimed.hooks.checkClaim({ token: TOKEN })
    expect(replay).toEqual({
      kind: 'replay',
      value: { token: TOKEN, account: ACCOUNT, txHash: `unknown:verified-by-fee-state:${TOKEN}` },
    })
    const owing = hooksWith({
      fees: { get: async () => ({ claimableToken: 0n, claimableQuote: 9n }) },
    })
    await expect(owing.hooks.checkClaim({ token: TOKEN })).resolves.toEqual({ kind: 'proceed' })
  })

  it('checkRegisterPad / checkClaimAll are ledger-only (no chain read-back)', async () => {
    const { ledger, hooks } = hooksWith({
      fees: { get: async () => { throw new Error('must not be called') } },
    })
    // Defaulted account/operator resolve through the wallet address, the
    // same defaulting the send paths key on — raw guard args omit them.
    await expect(hooks.checkClaimAll({})).resolves.toEqual({ kind: 'unknown' })
    await ledger.run(claimAllKeyFor(ACCOUNT as never), async () => ({ txHashes: ['0x1'] }), runOpts())
    await expect(hooks.checkClaimAll({})).resolves.toEqual({
      kind: 'replay',
      value: { txHashes: ['0x1'] },
    })
    await expect(hooks.checkRegisterPad({})).resolves.toEqual({ kind: 'unknown' })
    await ledger.run(registerPadKeyFor({}, ACCOUNT as never), async () => ({ launchpadId: '7' }), runOpts())
    await expect(hooks.checkRegisterPad({})).resolves.toEqual({
      kind: 'replay',
      value: { launchpadId: '7' },
    })
  })
})
