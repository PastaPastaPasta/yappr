import { DEVNET_NAME, getConfiguredNetwork } from '@/lib/constants'
import { bundleKey, bundledContractsFor } from '@/lib/contracts/bundled-contracts'
import { logger } from '@/lib/logger'
import { electionFactsOf, type ElectionFacts } from './moderation-election-service'

/**
 * The election facts of `contractId` from the contract snapshot this build
 * ships (its creation time and declaration), or null when the build has no
 * snapshot of it. No network: the snapshot is parsed with the SDK's wasm.
 */
export async function bundledElectionFacts(contractId: string): Promise<ElectionFacts | null> {
  try {
    const bundle = await bundledContractsFor(bundleKey(getConfiguredNetwork(), DEVNET_NAME))
    const entry = bundle?.contracts[contractId]
    if (!entry) return null
    const { DataContract, PlatformVersion, ensureInitialized } = await import('@dashevo/evo-sdk')
    await ensureInitialized()
    // The snapshot is trusted as the SDK's own seeding trusts it: no structural validation.
    const contract = DataContract.fromBase64(entry.bytes, false, PlatformVersion.latest())
    try {
      return electionFactsOf(contract)
    } finally {
      contract.free()
    }
  } catch (error) {
    logger.warn(`Bundled election: the snapshot of ${contractId} could not be read`, error)
    return null
  }
}
