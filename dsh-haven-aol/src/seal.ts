/**
 * Seal-side primitives for Haven-AOL: Filecoin Encryption Envelope (FEE,
 * FRC-0120) file encryption/decryption via `filecoin-encryption-envelope`,
 * IBE key-wrapping under the canister's verification key, and v1 gate
 * metadata construction.
 *
 * Sourcing rules (same as aol.ts — do not break):
 * - Derivation inputs, epochs, v3/v4 metadata build/parse, and EIP-712
 *   builders come from the `haven-aol` SDK verbatim. Only the v1 metadata
 *   builder is ported here (from `haven-aol` Python `core.py`: the TS SDK
 *   never grew one), and it round-trips through the SDK's own v1 parser.
 * - File payloads ship exclusively in FEE (FRC-0120) scheme 2 (COSE_Encrypt
 *   Tag 96 + chunked AES-256-GCM STREAM, alg -65793, 256 KiB default chunks),
 *   matching `haven-cli/haven_cli/crypto/fee.py`. The VetKD key is the KEK;
 *   every file gets a fresh 32-byte CEK wrapped with A256KW (alg -5) inside
 *   its envelope, with a 16-byte `kid = sha256("haven-fee-kid:" || derivationInput)[:16]`.
 * - IBE wrapping calls `@icp-sdk/vetkeys` `IbeCiphertext.encrypt` with the
 *   canister-fetched verification key (never a locally derived guess):
 *   the DPK comes from `getVetKDPublicKey[V3][V4]`, exactly like the
 *   Python sealer's `_get_or_cache_derived_public_key`.
 *
 * Custody: v1/v4 KEKs and all IBE plaintexts stay inside the sealing call;
 * v3 epoch KEKs live in the epoch cache, which a configured keyStorePath
 * keeps across restarts (see `./keyStore.ts`). Per-file CEKs are generated
 * fresh for every seal and zeroed immediately after the envelope stream
 * finishes. The only key-derived output is the SHA-256 commitment
 * (`keySha256`), which proves which KEK sealed a file without revealing it.
 *
 * @module dsh-haven-aol/seal
 */

import { createHash, randomBytes } from 'node:crypto'
import * as fee from 'filecoin-encryption-envelope'
import { DerivedPublicKey, IbeCiphertext, IbeIdentity, IbeSeed } from '@icp-sdk/vetkeys'
import { VALID_CHAINS } from 'haven-aol'

/** v1 gate metadata JSON shape (mirrors the SDK's parsed `GateMetadata`). */
export interface GateMetadataV1Json {
  version: 1
  cid: string
  chain: string
  tokenAddress: string
  threshold: string
  encryptedAesKey: string
}

const TOKEN_ADDR_RE = /^0x[0-9a-fA-F]{40}$/

function requireChain(chain: string): void {
  if (!(VALID_CHAINS as readonly string[]).includes(chain)) {
    throw new Error(`dsh-haven-aol: invalid chain ${JSON.stringify(chain)} (want one of ${(VALID_CHAINS as readonly string[]).join(', ')})`)
  }
}

function requireTokenAddress(tokenAddress: string): void {
  if (!TOKEN_ADDR_RE.test(tokenAddress)) {
    throw new Error(`dsh-haven-aol: invalid token address ${JSON.stringify(tokenAddress)} (want 0x + 40 hex)`)
  }
}

function requireThreshold(threshold: bigint | number): bigint {
  const value = typeof threshold === 'bigint' ? threshold : BigInt(Math.trunc(threshold))
  if (value <= 0n) throw new Error(`dsh-haven-aol: threshold must be > 0, got ${String(threshold)} (free content ships clear — never sealed)`)
  return value
}

/**
 * Build v1 gate metadata (ported from Python `core.build_gate_metadata`:
 * field order and threshold-as-string match; the TS SDK has no v1
 * builder). Validates like the v3/v4 SDK builders.
 */
export function buildGateMetadataV1(args: {
  cid: string
  chain: string
  tokenAddress: string
  threshold: bigint | number
  encryptedAesKey: string
}): GateMetadataV1Json {
  requireChain(args.chain)
  requireTokenAddress(args.tokenAddress)
  const threshold = requireThreshold(args.threshold)
  if (typeof args.cid !== 'string' || args.cid.length === 0) {
    throw new Error('dsh-haven-aol: cid must be a non-empty string')
  }
  if (typeof args.encryptedAesKey !== 'string' || args.encryptedAesKey.length === 0) {
    throw new Error('dsh-haven-aol: encryptedAesKey must be a non-empty base64 string')
  }
  return {
    version: 1,
    cid: args.cid,
    chain: args.chain,
    tokenAddress: args.tokenAddress,
    threshold: threshold.toString(),
    encryptedAesKey: args.encryptedAesKey,
  }
}

/** Canonical v1 JSON: fixed field order, matching the SDK v3/v4 serializers. */
export function gateMetadataV1ToJson(meta: GateMetadataV1Json): string {
  if (meta.version !== 1) {
    throw new Error(`dsh-haven-aol: gateMetadataV1ToJson expects version=1, got ${String(meta.version)}`)
  }
  return JSON.stringify({
    version: meta.version,
    cid: meta.cid,
    chain: meta.chain,
    tokenAddress: meta.tokenAddress,
    threshold: meta.threshold,
    encryptedAesKey: meta.encryptedAesKey,
  })
}

/** Default FEE scheme 2 plaintext chunk size (256 KiB, matching `haven-cli` and `filecoin-encryption-envelope`). */
export const FEE_CHUNK_SIZE = fee.constants.DEFAULT_CHUNK_SIZE

/**
 * Derive the 16-byte FEE recipient `kid` from a Haven-AOL derivation input.
 * Matches `haven_cli/crypto/fee.py` (`_kid_for_gate`) byte-for-byte:
 * `sha256("haven-fee-kid:" || derivationInput)[:16]`.
 */
export function deriveFeeKid(derivationInput: Uint8Array): Uint8Array {
  const hash = createHash('sha256')
  hash.update('haven-fee-kid:')
  hash.update(derivationInput)
  return new Uint8Array(hash.digest().subarray(0, 16))
}

/**
 * Cheap prefix check for a FEE (FRC-0120) COSE envelope:
 * - COSE_Encrypt (CBOR Tag 96): `0xd8 0x60`
 * - COSE_Encrypt0 (CBOR Tag 16): `0xd0`
 */
export function isFeeEnvelope(data: Uint8Array): boolean {
  if (data.length < 2) return false
  return (data[0] === 0xd8 && data[1] === 0x60) || data[0] === 0xd0
}

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes)
      controller.close()
    },
  })
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.length
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/**
 * Encrypt bytes into a FEE (FRC-0120) scheme 2 envelope (COSE_Encrypt Tag 96,
 * chunked AES-256-GCM STREAM alg -65793) with a fresh 32-byte CEK wrapped
 * under `kek` using A256KW (alg -5).
 */
export async function encryptFileFee(
  plaintext: Uint8Array,
  kek: Uint8Array,
  opts?: { kid?: Uint8Array; chunkSize?: number },
): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`dsh-haven-aol: AES key must be ${fee.constants.KEY_SIZE} bytes, got ${kek.length}`)
  }
  const cek = freshAesKey()
  try {
    const recipient = opts?.kid !== undefined
      ? { alg: fee.constants.ALG_A256KW, kek, kid: opts.kid }
      : { alg: fee.constants.ALG_A256KW, kek }
    const encryptedStream = streamFromBytes(plaintext).pipeThrough(
      fee.encrypt({
        cek,
        contentLength: plaintext.length,
        ...(opts?.chunkSize !== undefined ? { chunkSize: opts.chunkSize } : {}),
        recipients: [recipient],
      }),
    )
    return await collectStream(encryptedStream)
  } finally {
    cek.fill(0)
  }
}

/**
 * Decrypt a FEE (FRC-0120) scheme 2 envelope using an A256KW KEK.
 * Tries the `kid`-matched recipient first when `opts.kid` is supplied, and
 * also allows matching kidless recipients with the same KEK.
 */
export async function decryptFileFee(
  sealed: Uint8Array,
  kek: Uint8Array,
  opts?: { kid?: Uint8Array },
): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`dsh-haven-aol: AES key must be ${fee.constants.KEY_SIZE} bytes, got ${kek.length}`)
  }
  if (!isFeeEnvelope(sealed)) {
    throw new Error('dsh-haven-aol: payload is not a FEE (FRC-0120) COSE envelope')
  }
  const keys = opts?.kid !== undefined ? [{ kek, kid: opts.kid }, { kek }] : [{ kek }]
  const unwrapper = await fee.recipients.createA256KWUnwrapper(keys)
  const decryptedStream = streamFromBytes(sealed).pipeThrough(fee.decryptWith(unwrapper))
  return await collectStream(decryptedStream)
}

/**
 * Authenticated byte-range decryption of a FEE (FRC-0120) scheme 2 envelope
 * in O(chunk_size) work. `start` is inclusive, `end` is exclusive.
 */
export async function decryptFileFeeRange(
  sealed: Uint8Array,
  kek: Uint8Array,
  start: number,
  end: number,
  opts?: { kid?: Uint8Array },
): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`dsh-haven-aol: AES key must be ${fee.constants.KEY_SIZE} bytes, got ${kek.length}`)
  }
  if (!isFeeEnvelope(sealed)) {
    throw new Error('dsh-haven-aol: payload is not a FEE (FRC-0120) COSE envelope')
  }
  const keys = opts?.kid !== undefined ? [{ kek, kid: opts.kid }, { kek }] : [{ kek }]
  const unwrapper = await fee.recipients.createA256KWUnwrapper(keys)
  const result = await fee.decryptRangeWith(sealed, unwrapper, { offset: start, length: end - start })
  return await collectStream(result.stream)
}

/**
 * IBE-wrap one AES key (KEK) under a canister verification key.
 * @param dpkBytes - `getVetKDPublicKey[V3][V4]` bytes for the gate version.
 * @param derivationInput - SDK-computed derivation input (the IBE identity).
 * @param aesKey - 32-byte AES key (KEK).
 * @returns standard-base64 serialized `IbeCiphertext` (the gate's `encryptedAesKey`).
 */
export function ibeEncryptAesKey(dpkBytes: Uint8Array, derivationInput: Uint8Array, aesKey: Uint8Array): string {
  if (aesKey.length !== 32) {
    throw new Error(`dsh-haven-aol: AES key must be 32 bytes, got ${aesKey.length}`)
  }
  const dpk = DerivedPublicKey.deserialize(dpkBytes)
  const identity = IbeIdentity.fromBytes(derivationInput)
  const ciphertext = IbeCiphertext.encrypt(dpk, identity, aesKey, IbeSeed.random())
  return Buffer.from(ciphertext.serialize()).toString('base64')
}

/** Fresh 256-bit AES key. */
export function freshAesKey(): Uint8Array {
  return new Uint8Array(randomBytes(32))
}
