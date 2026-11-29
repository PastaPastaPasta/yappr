/**
 * Spending a stuck identity contract nonce on a transition that changes
 * nothing (#777), so whatever was signed at it earlier can never execute.
 *
 * The transition deletes a document that does not exist, at the chosen nonce.
 * Drive executes it as a paid refusal (40101, document not found, about 1.3M
 * credits or 0.08¢ at $60/DASH), which consumes the nonce exactly as a
 * successful write would, filling it in behind the tip if need be. Two
 * transitions at one nonce never both execute: if the earlier one (a wallet
 * request that was scanned, or a write that was only delayed) lands first, this
 * one is refused with the nonce already present, and nothing is spent.
 */
import { BatchTransition, BatchedTransition, Document, DocumentDeleteTransition, Identifier, PlatformVersion, PrivateKey, type StateTransition } from '@dashevo/wasm-sdk';
import { networkPlatformVersion } from '@/lib/platform-version.mjs';
import { extractErrorMessage, hasConsensusCode, isConsensusRefusal, isNonceSpentRefusal } from '@/lib/error-utils';
import { resolveSigningKey } from '@/lib/auth/signing-keys';
import { nonceVoidSigningRequest } from '@/lib/app-connect/signing-plan';
import { getEvoSdk } from './evo-sdk-service';

/** `voided`: this transition took the nonce. `taken`: something else already had. */
export type VoidVerdict = 'voided' | 'taken';

const DOCUMENT_NOT_FOUND = 40101;

/** Schema keywords under which a delete of a missing document could be refused before it pays, or pays more. */
const DELETE_GATES = ['indexOnly', 'tokenCost', 'actionFees', 'deleteConstraints', 'moderatorAbilities', 'retractedWhen'];

/** A document type whose owner may delete by id at no extra cost, or null when the contract has none. */
export function voidableDocumentType(schemas: Record<string, object>): string | null {
  for (const [name, schema] of Object.entries(schemas)) {
    const keywords = schema as Record<string, unknown>;
    if (keywords.canBeDeleted === false) continue;
    if (DELETE_GATES.some((gate) => keywords[gate] !== undefined)) continue;
    return name;
  }
  return null;
}

/** The no-op never reached Platform: nothing was broadcast, or the broadcast was refused before execution. */
export class VoidNotSentError extends Error {
  constructor(readonly reason: unknown) {
    super(extractErrorMessage(reason));
    this.name = 'VoidNotSentError';
  }
}

const isDocumentNotFound = (error: unknown) => hasConsensusCode(error, [DOCUMENT_NOT_FOUND]) || /document not found/i.test(extractErrorMessage(error));

/**
 * Send the no-op at `nonce` and wait for its verdict. Only a "document not
 * found" from the wait counts as the no-op having executed: refused at
 * broadcast, it never entered the mempool and spent nothing. Throws
 * {@link VoidNotSentError} when nothing went out, and any other error when
 * there is no verdict: the nonce may then be consumed or not, and the caller
 * reads it back.
 */
export async function voidNonce(ownerId: string, contractId: string, nonce: bigint): Promise<VoidVerdict> {
  const sdk = await getEvoSdk();
  let transition: StateTransition;
  try {
    const contract = await sdk.contracts.fetch(contractId);
    if (!contract) throw new Error(`Contract ${contractId} not found`);
    await sdk.contracts.addKnown(contract);
    const documentType = voidableDocumentType(contract.schemas);
    if (!documentType) throw new Error(`Contract ${contractId} has no document type a no-op delete can target`);
    const identity = await sdk.identities.fetch(ownerId);
    if (!identity) throw new Error('Identity not found');
    const key = await resolveSigningKey(ownerId, identity.publicKeys, nonceVoidSigningRequest(contractId, documentType));
    const missing = Document.fromJSON({
      $formatVersion: '0',
      $id: new Identifier(crypto.getRandomValues(new Uint8Array(32))).toBase58(),
      $ownerId: ownerId,
      $dataContractId: contractId,
      $type: documentType,
      $revision: '1',
    }, networkPlatformVersion(PlatformVersion, sdk));
    const remove = new DocumentDeleteTransition({ document: missing, identityContractNonce: nonce });
    const batch = BatchTransition.fromBatchedTransitions([new BatchedTransition(remove.toDocumentTransition())], ownerId, 0);
    transition = batch.toStateTransition();
    for (const used of [missing, remove, batch]) used.free();
    transition.setIdentityContractNonce(nonce);
    const privateKey = PrivateKey.fromWIF(key.wif);
    try {
      transition.sign(privateKey, key.identityKey);
    } finally {
      privateKey.free();
    }
  } catch (error) {
    throw new VoidNotSentError(error);
  }
  try {
    try {
      await sdk.stateTransitions.broadcastStateTransition(transition);
    } catch (error) {
      if (isNonceSpentRefusal(error)) return 'taken';
      if (isConsensusRefusal(error)) throw new VoidNotSentError(error);
      throw error;
    }
    try {
      await sdk.stateTransitions.waitForResponse(transition);
      return 'voided';
    } catch (error) {
      if (isNonceSpentRefusal(error)) return 'taken';
      if (isDocumentNotFound(error)) return 'voided';
      throw error;
    }
  } finally {
    transition.free();
  }
}
