import { createPublicClient, http } from 'viem'
import * as chains from '@filoz/synapse-core/chains'
import { getApprovedPDPProviders } from '@filoz/synapse-core/sp-registry'
const client = createPublicClient({ chain: chains.calibration, transport: http('https://api.calibration.node.glif.io/rpc/v1') })
const providers = await getApprovedPDPProviders(client)
for (const p of providers) {
  const pdp = p.pdp ?? {}
  const data = pdp.data ?? {}
  console.log('id=%s url=%s maxPiece=%s minPiece=%s name=%s', String(p.id), String(pdp.serviceURL ?? ''), String(data.maxPieceSizeInBytes ?? '?'), String(data.minPieceSizeInBytes ?? '?'), String(data.name ?? pdp.name ?? ''))
}
