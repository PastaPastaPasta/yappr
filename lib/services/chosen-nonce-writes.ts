import { ChosenWriteNotSentError } from './identity-nonce'
import type { EvoSDK } from '@dashevo/evo-sdk'
import { networkPlatformVersion } from '@/lib/platform-version.mjs'
import {
  BatchTransition, BatchedTransition, ContractFeeClaim, ContractUserModeration,
  Document, DocumentDeleteTransition, DocumentReplaceTransition, PrivateKey, PlatformVersion, Identifier,
  VerifiedContractFeeClaim,
  VerifiedContractTeamActionSignature, VerifiedDocuments, VerifiedContractModerationListStatuses,
  VerifiedContractDocumentRemoval,
  type ContractUserModerationTransitionOptions, type ContractModerationReason, type IdentifierLike, type IdentityPublicKey,
  type StateTransition, type StateTransitionProofResultType,
} from '@dashevo/wasm-sdk'

type Documents = EvoSDK['documents']
type Contracts = EvoSDK['contracts']
type FetchedContract = NonNullable<Awaited<ReturnType<Contracts['fetch']>>>

/** Each SDK's contracts, fetched and made known once: every write that has a builder signs through here. */
const knownContracts = new WeakMap<EvoSDK, Map<string, Promise<FetchedContract>>>()

function knownContract(sdk: EvoSDK, contractId: IdentifierLike): Promise<FetchedContract> {
  let contracts = knownContracts.get(sdk)
  if (!contracts) knownContracts.set(sdk, contracts = new Map())
  const key = new Identifier(contractId).toBase58()
  let contract = contracts.get(key)
  if (!contract) {
    contract = (async () => {
      const fetched = await sdk.contracts.fetch(contractId)
      if (!fetched) throw new Error('This item is no longer available.')
      await sdk.contracts.addKnown(fetched)
      return fetched
    })()
    contracts.set(key, contract)
    contract.catch(() => { if (contracts.get(key) === contract) contracts.delete(key) })
  }
  return contract
}

/** Writes with an explicit nonce: past one a wallet or a dropped create still owns, or past every nonce this browser signed (#604). */
export function chosenNonceWrites(sdk: EvoSDK, ownerId: string, nonce: bigint, wif: string, identityKey: IdentityPublicKey, assertLive?: () => void, sending?: () => void) {
  let broadcastStarted = false
  function unsent<A extends unknown[], R>(operation: (...args: A) => Promise<R>) {
    return async (...args: A): Promise<R> => {
      try { return await operation(...args) }
      catch (error) {
        if (!broadcastStarted) throw new ChosenWriteNotSentError(error)
        throw error
      }
    }
  }

  const prepare = (contractId: IdentifierLike) => knownContract(sdk, contractId)

  async function send(transition: StateTransition, strict = false): Promise<StateTransitionProofResultType> {
    const privateKey = PrivateKey.fromWIF(wif)
    try {
      assertLive?.()
      transition.sign(privateKey, identityKey)
      sending?.()
      broadcastStarted = true
      return await (strict ? sdk.stateTransitions.broadcastAndWait(transition) : sdk.stateTransitions.broadcastAndWaitForAffectedState(transition))
    } finally {
      privateKey.free()
      transition.free()
    }
  }

  function batch(transition: BatchedTransition): StateTransition {
    const stateTransition = BatchTransition.fromBatchedTransitions([transition], ownerId, 0).toStateTransition()
    stateTransition.setIdentityContractNonce(nonce)
    return stateTransition
  }

  async function moderate(options: Omit<ContractUserModerationTransitionOptions, 'ownerId' | 'identityContractNonce'>) {
    await prepare(options.dataContractId)
    return send(new ContractUserModeration({ ...options, ownerId, identityContractNonce: nonce }).toStateTransition())
  }

  const userAction = unsent(async (action: ContractUserModerationTransitionOptions['action'], options: Parameters<Contracts['unbanUser']>[0] & { reason?: ContractModerationReason; until?: bigint }) => {
    const result = await moderate({ action, dataContractId: options.contractId, identityId: options.identityId, ...(options.until === undefined ? {} : { until: options.until }), ...(options.reason === undefined ? {} : { reason: options.reason }) })
    if (!(result instanceof VerifiedContractModerationListStatuses)) throw unverifiedResult()
  })

  return {
    documents: {
      deleteByValues: unsent(async (document: Document): Promise<void> => {
        await prepare(document.dataContractId)
        // The WASM constructor exposes delete-by-id only; the index-only wire
        // kind carries the full tuple, including its committed creation time.
        const transition = new DocumentDeleteTransition({ document, identityContractNonce: nonce })
        const encoded = BatchTransition.fromStateTransition(batch(new BatchedTransition(transition.toDocumentTransition()))).toObject()
        encoded.transitions = encoded.transitions.map(base => ({
          ...document.properties,
          ...base,
          $action: 'indexOnlyDelete',
          ...(document.createdAt === undefined ? {} : { $createdAt: document.createdAt }),
        }))
        const result = await send(BatchTransition.fromObject(encoded).toStateTransition())
        requireDocument(result, document.id.toBase58(), true)
      }),
      replace: unsent(async (options: Parameters<Documents['replace']>[0]): Promise<void> => {
        const revision = options.document.revision
        if (revision === undefined) throw new Error('This item could not be updated. Refresh the page and try again.')
        await prepare(options.document.dataContractId)
        const replace = new DocumentReplaceTransition({ document: options.document, identityContractNonce: nonce })
        replace.revision = revision
        const result = await send(batch(new BatchedTransition(replace.toDocumentTransition())), true)
        requireDocument(result, options.document.id.toBase58(), false)
      }),
      delete: unsent(async (options: Parameters<Documents['delete']>[0]): Promise<void> => {
        const target = options.document
        await prepare(target.dataContractId)
        const encoded = {
          $formatVersion: '0', $id: new Identifier(target.id).toBase58(),
          $ownerId: new Identifier(target.ownerId).toBase58(),
          $dataContractId: new Identifier(target.dataContractId).toBase58(),
          $type: target.documentTypeName, $revision: '1',
        }
        const document = target instanceof Document ? target : Document.fromJSON(encoded, networkPlatformVersion(PlatformVersion, sdk))
        const result = await send(batch(new BatchedTransition(new DocumentDeleteTransition({ document, identityContractNonce: nonce }).toDocumentTransition())), true)
        requireDocument(result, document.id.toBase58(), true)
      }),
    },
    contracts: {
      banUser: (options: Parameters<Contracts['banUser']>[0]) => userAction('ban', options),
      unbanUser: (options: Parameters<Contracts['unbanUser']>[0]) => userAction('unban', options),
      suspendUser: (options: Parameters<Contracts['suspendUser']>[0]) => userAction('suspend', options),
      unsuspendUser: (options: Parameters<Contracts['unsuspendUser']>[0]) => userAction('unsuspend', options),
      warnUser: (options: Parameters<Contracts['warnUser']>[0]) => userAction('warn', options),
      clearUserWarnings: (options: Parameters<Contracts['clearUserWarnings']>[0]) => userAction('clearWarnings', options),
      moderatorDeleteDocument: unsent(async (options: Parameters<Contracts['moderatorDeleteDocument']>[0]): Promise<void> => {
        const result = await moderate({ action: 'deleteDocument', dataContractId: options.contractId, documentTypeName: options.documentTypeName, documentId: options.documentId, reason: options.reason })
        if (!(result instanceof VerifiedContractDocumentRemoval)) requireDocument(result, new Identifier(options.documentId).toBase58(), true)
      }),
      moderatorRestoreDocument: unsent(async (options: Parameters<Contracts['moderatorRestoreDocument']>[0]): Promise<void> => {
        // Serialized against the contract as it is now, as the snapshot was decoded, never a copy cached earlier.
        const contract = await sdk.contracts.fetch(options.contractId)
        if (!contract) throw new Error('This item is no longer available.')
        await sdk.contracts.addKnown(contract)
        const result = await moderate({ action: 'restoreDocument', dataContractId: options.contractId, documentTypeName: options.documentTypeName, document: options.document.toBytes(contract, networkPlatformVersion(PlatformVersion, sdk)) })
        if (!(result instanceof VerifiedContractDocumentRemoval)) throw unverifiedResult()
      }),
      moderatorChangeDocumentFields: unsent(async (options: Parameters<Contracts['moderatorChangeDocumentFields']>[0]) => {
        const result = await moderate({ action: 'changeDocumentFields', dataContractId: options.contractId, documentTypeName: options.documentTypeName, documentId: options.documentId, fields: options.fields, reason: options.reason })
        const document = requireDocument(result, new Identifier(options.documentId).toBase58(), false)
        if (!document) throw unverifiedResult()
        return document
      }),
      moderatorDeleteSettledDocument: unsent(async (options: Parameters<Contracts['moderatorDeleteSettledDocument']>[0]) => {
        const result = await moderate({ action: 'deleteSettledDocument', dataContractId: options.contractId, documentTypeName: options.documentTypeName, documentId: options.documentId, reason: options.reason })
        if (!(result instanceof VerifiedContractTeamActionSignature)) throw unverifiedResult()
        return result
      }),
      moderatorApproveTeamAction: unsent(async (options: Parameters<Contracts['moderatorApproveTeamAction']>[0]) => {
        const result = await moderate({ action: 'approveTeamAction', dataContractId: options.contractId, actionId: options.actionId })
        if (!(result instanceof VerifiedContractTeamActionSignature) || result.actionId.toBase58() !== new Identifier(options.actionId).toBase58()) throw unverifiedResult()
        return result
      }),
      claimFees: unsent(async (options: Parameters<Contracts['claimFees']>[0]) => {
        await prepare(options.contractId)
        const result = await send(new ContractFeeClaim({ ownerId, dataContractId: options.contractId, identityContractNonce: nonce, pot: options.pot }).toStateTransition())
        if (!(result instanceof VerifiedContractFeeClaim)) throw unverifiedResult()
        return result
      }),
    },
  }
}

function unverifiedResult(): Error {
  const error = new Error('The network could not confirm this change. Check before trying again.')
  error.name = 'DriveProofError'
  return error
}

function requireDocument(result: StateTransitionProofResultType, id: string, deleted: boolean): Document | undefined {
  if (!(result instanceof VerifiedDocuments)) throw unverifiedResult()
  for (const [key, value] of result.documents as Map<unknown, unknown>) {
    const documentId = key instanceof Identifier ? key.toBase58() : String(key)
    if (documentId !== id) continue
    if (deleted && value === undefined) return undefined
    if (!deleted && value instanceof Document) return value
  }
  throw unverifiedResult()
}

