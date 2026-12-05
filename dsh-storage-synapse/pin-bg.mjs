#!/usr/bin/env node
/**
 * pin-bg.mjs — background pin runner for the harness synapse backend.
 *
 * Why this exists: the 350 MB Moby .enc upload exceeds the interactive
 * tool-call window and the harness tore the tool call down twice with
 * "The tool call was interrupted after it was recorded, but no result was
 * durably recorded." This script runs the SAME code path (FilecoinBackend
 * from dsh-storage-synapse) outside the interactive turn so the upload can
 * finish. It reuses the profile's exact storage options, writes the same
 * root->piece ledger, and never prints key material.
 */
import { readFileSync } from 'node:fs'
import { privateKeyToAccount } from 'viem/accounts'
import { FilecoinBackend } from './lib/synapse.js'

const EXPECTED_ADDRESS = '0x5C32469325d4093aB142DDdC1305F91d76e45141'
const PIECE_LEDGER = '/var/lib/herald/downloads/synapse-piece-ledger.json'
const RPC_URL = 'https://api.calibration.node.glif.io/rpc/v1'

function readKey() {
  const envFile = '/root/.config/haven/haven.env'
  const raw = readFileSync(envFile, 'utf8')
  for (const line of raw.split('\n')) {
    const m = /^([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line.trim())
    if (!m) continue
    const [, name, value] = m
    if (name === 'HAVEN_PRIVATE_KEY' || name === 'AGENT_EVM_KEY') {
      const v = value.replace(/^['"]|['"]$/g, '').trim()
      if (/^0x[0-9a-fA-F]{64}$/.test(v)) return v
    }
  }
  throw new Error('no hex private key found in haven.env')
}

const key = readKey()
const account = privateKeyToAccount(key.toLowerCase())
console.log(`[pin-bg] signer address ${account.address}`)
if (account.address.toLowerCase() !== EXPECTED_ADDRESS.toLowerCase()) {
  throw new Error(`signer address mismatch: ${account.address} != ${EXPECTED_ADDRESS}`)
}

const providerIds = (process.env.PIN_PROVIDERS ?? '42')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0)
  .map((s) => BigInt(s))
console.log(`[pin-bg] provider ids ${providerIds.map(String).join(',')}`)

const target = process.argv[2]
if (!target) throw new Error('usage: node pin-bg.mjs <file>')

const started = Date.now()
let lastError
for (const providerId of providerIds) {
  const backend = new FilecoinBackend({
    getAccount: async () => account,
    rpcUrl: RPC_URL,
    networkMode: 'calibration',
    withCDN: true,
    copies: 1,
    providerIds: [providerId],
    pieceLedgerPath: PIECE_LEDGER,
    autoFund: true,
    maxAutoFundUsdfc: '10',
    autoFundRunwayDays: 30,
  })
  try {
    console.log(`[pin-bg] trying provider ${providerId}`)
    const result = await backend.store({ path: target })
    console.log(`[pin-bg] done in ${((Date.now() - started) / 1000).toFixed(1)}s provider=${providerId}`)
    console.log(`[pin-bg] RESULT_JSON ${JSON.stringify({ ...result, target, providerId: String(providerId) })}`)
    process.exit(0)
  } catch (err) {
    lastError = err
    console.log(`[pin-bg] provider ${providerId} failed: ${err?.message ?? err}`)
  }
}
throw lastError ?? new Error('all providers failed')
