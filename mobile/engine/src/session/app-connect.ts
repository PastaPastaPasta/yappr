import type { AppConnectGrant } from 'platform-auth'
import { YAPPR_APP_SCHEMES } from '@/lib/app-connect/callback-channel'
import type { AppConnectCarrierUris } from '@/lib/app-connect/carrier'
import { appConnectPins, isAppConnectBuild } from '@/lib/app-connect/config'
import {
  AppConnectLogin,
  type AppConnectLoginState,
  type AppConnectUnavailableReason,
  type StoredAppConnectRequest,
} from '@/lib/app-connect/login-flow'
import { requestRecordsFor } from '@/lib/app-connect/pending-request'
import { appConnectPlatformPort } from '@/lib/app-connect/platform-port'
import { appConnectSessions } from '@/lib/app-connect/session-manager'
import { appConnectCallbackUrl } from '@/lib/app-connect/yappr-request'
import { logger } from '@/lib/logger'
import { dpnsService } from '@/lib/services/dpns-service'
import { RpcError } from '../protocol/envelope'
import { APP_CONNECT_CARRIERS } from './app-connect-carriers'

/**
 * Wallet sign-in through App Connect (docs/APP_CONNECT_PROFILE.md), the
 * engine side of web's `useAppConnectLogin`: lib's `AppConnectLogin` makes
 * the request, polls for answers and verifies each one on chain, and this
 * module reports its state to the host (`session.appConnect` events) and
 * hands the grant the user confirms to the session module.
 *
 * The request (its ephemeral key wrapped under the key ring's device key) is
 * kept in the secure area until it is answered or runs out, so an app killed
 * while the wallet is open resumes it (`start` without `fresh`).
 *
 * Each kind of request has its own slot. A renewal's names its account, so
 * the host files it with that account's secrets, which only its own boot
 * reads. A sign-in, and signing an account in again ("Sign in again"), happen
 * signed out, so theirs are in slots that name no account, which the host
 * keeps in the shared bucket every signed-out boot reads; the account a
 * "Sign in again" is for is the request's own identity hint.
 */

export interface AppConnectCandidateDTO {
  identityId: string
  username: string | null
}

export type AppConnectPhaseDTO =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'unavailable'; reason: AppConnectUnavailableReason }
  /**
   * `requestHash`: what the wallet's return link names (`r=`), hex. `uri` is the
   * request's `dashpay://connect` link; `uris` lists it under its carrier
   * ({@link APP_CONNECT_CARRIERS}).
   */
  | { phase: 'waiting'; uri: string; uris?: AppConnectCarrierUris; requestHash: string }
  /** Verified answers; polling goes on, so another account that answers is added. */
  | { phase: 'confirm'; uri: string; uris?: AppConnectCarrierUris; requestHash: string; candidates: AppConnectCandidateDTO[] }
  /** No answer within the request's 10 minutes. */
  | { phase: 'timeout'; uri: string; uris?: AppConnectCarrierUris; requestHash: string }
  /** Something kept answering the request: start again. */
  | { phase: 'too-many' }

/** `flow` numbers each `start`, so the host can drop a late event of an earlier one. `renew`: only the signed-in account may answer. */
export type AppConnectFlowDTO = AppConnectPhaseDTO & { flow: number; renew: boolean }

/** Where the wallet sends the user back: yap.pr's return page for this app, which opens the app by its scheme. */
export interface AppConnectReturn {
  /** The app's prefix on yap.pr: `/devnet`, or empty. */
  webBasePath: string
  /** The app's URL scheme (`yappr-dev`). */
  scheme: string
}

/** Which stored request: a renewal of `identityHint`, or a sign-in (as `identityHint` only, when it names one). */
export interface AppConnectRequestKind {
  identityHint?: string
  renew?: boolean
}

const REAUTH_SLOT = 'reauth'

function slotOf({ identityHint, renew }: AppConnectRequestKind): string | undefined {
  if (renew) return identityHint
  return identityHint === undefined ? undefined : REAUTH_SLOT
}

function slotName(kind: AppConnectRequestKind): string {
  return `pending-request:${slotOf(kind) ?? 'login'}`
}

/** Which signed-out request (`login` or `reauth`) was opened last: the one a killed launch was answering. */
const ACTIVE_SIGN_IN = 'pending-request:active-sign-in'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Mark writes run one at a time, so a start that puts back the mark it overtook never lands after a newer mark. */
let marks: Promise<unknown> = Promise.resolve()

/**
 * Durable before the request reaches the wallet: a kill while the wallet answers resumes this request. False if it
 * could not be saved, or if the start was overtaken while it was saved (`current`): the mark of the request opened
 * before is then put back, so an overtaken start leaves no mark of its own.
 */
function markActiveSignIn(slot: string, current: () => boolean, durable?: () => Promise<void>): Promise<boolean> {
  const run = marks.then(() => writeActiveSignIn(slot, current, durable))
  marks = run.catch(() => undefined)
  return run
}

async function writeActiveSignIn(slot: string, current: () => boolean, durable?: () => Promise<void>): Promise<boolean> {
  if (!current()) return false
  const store = appConnectSessions.keyStore()
  const network = appConnectSessions.network()
  let previous: Uint8Array | null = null
  try {
    try {
      previous = await store.loadSecret(network, ACTIVE_SIGN_IN, { strict: true })
      await store.saveSecret(network, ACTIVE_SIGN_IN, encoder.encode(slot))
      await durable?.()
    } catch (error) {
      logger.warn('App Connect: could not record the sign-in in progress:', error)
      return false
    }
    if (current()) return true
    try {
      if (previous) await store.saveSecret(network, ACTIVE_SIGN_IN, previous)
      else await store.deleteSecret(network, ACTIVE_SIGN_IN)
      await durable?.()
    } catch (error) {
      logger.warn('App Connect: could not put back the sign-in in progress:', error)
    }
    return false
  } finally {
    previous?.fill(0)
  }
}

/** Throws when the mark cannot be read, so a launch never takes a failed read for no mark. */
async function activeSignIn(): Promise<string | null> {
  const bytes = await appConnectSessions.keyStore().loadSecret(appConnectSessions.network(), ACTIVE_SIGN_IN, { strict: true })
  if (!bytes) return null
  try {
    return decoder.decode(bytes)
  } finally {
    bytes.fill(0)
  }
}

function recordsFor(kind: AppConnectRequestKind): ReturnType<typeof requestRecordsFor> {
  return requestRecordsFor(slotOf(kind))
}

/**
 * The stored request of this kind, if it is still answerable. A "Sign in again" slot holds one account's at a time.
 * `strict`: a failed read throws rather than reading as no request.
 */
async function loadRequest(kind: AppConnectRequestKind, strict = false): Promise<StoredAppConnectRequest | null> {
  const records = recordsFor(kind)
  const record = await (strict ? records.loadStrict() : records.load())
  return record && record.identityHint === kind.identityHint ? record : null
}

const WEB_ORIGIN = 'https://yap.pr'
const BASE_PATH = /^(?:\/[a-z0-9-]+)?$/

/**
 * The wallet's return link. The profile allows only https links on a host
 * the wallet ties to the app, so it is yap.pr's `/connect` page, as on web,
 * with `app=<scheme>`: that page then opens the app instead of signing in on
 * the web. The link is only a nudge to poll; nothing in it is trusted.
 */
export function appConnectReturnUrl(target: AppConnectReturn, requestHashHex: string): string | undefined {
  const url = appConnectCallbackUrl(WEB_ORIGIN, target.webBasePath, requestHashHex)
  if (!url) return undefined
  const parsed = new URL(url)
  parsed.searchParams.set('app', target.scheme)
  return parsed.toString()
}

function checkReturn(target: unknown): AppConnectReturn {
  const { webBasePath, scheme } = (target ?? {}) as Partial<AppConnectReturn>
  if (typeof webBasePath !== 'string' || !BASE_PATH.test(webBasePath) || typeof scheme !== 'string' || !(YAPPR_APP_SCHEMES as readonly string[]).includes(scheme)) {
    throw new RpcError('returnTo must name the app\'s yap.pr prefix and scheme', 'BAD_REQUEST')
  }
  return { webBasePath, scheme }
}

export function createAppConnectFlow(options: { emit(state: AppConnectFlowDTO): void; durable?: () => Promise<void> }) {
  let login: AppConnectLogin | null = null
  /** The identity a renewal is for; undefined for a sign-in. */
  let renewFor: string | undefined
  /** The only identity that may answer (a renewal's, or the account signed in again), if any. */
  let hint: string | undefined
  let flow = 0
  let state: AppConnectFlowDTO = { flow, renew: false, phase: 'idle' }
  /** The login state last seen, so a confirm whose names resolve late is dropped once superseded. */
  let latest: AppConnectLoginState | null = null

  function set(next: AppConnectFlowDTO): void {
    state = next
    options.emit(next)
  }

  async function names(candidates: { identityId: string }[]): Promise<AppConnectCandidateDTO[]> {
    return Promise.all(candidates.map(async ({ identityId }) => ({
      identityId,
      username: await dpnsService.resolveUsername(identityId).catch(() => null),
    })))
  }

  function publish(id: number, instance: AppConnectLogin, next: AppConnectLoginState): void {
    if (id !== flow) return
    latest = next
    const base = { flow: id, renew: renewFor !== undefined }
    const requestHash = instance.requestHashHex() ?? ''
    switch (next.phase) {
      case 'confirm':
        names(next.candidates)
          .then((candidates) => {
            if (latest === next) set({ ...base, phase: 'confirm', uri: next.uri, uris: next.uris, requestHash, candidates })
          })
          .catch((error: unknown) => logger.warn('App Connect: could not read the answering accounts:', error))
        return
      case 'waiting':
      case 'timeout':
        set({ ...base, phase: next.phase, uri: next.uri, uris: next.uris, requestHash })
        return
      default:
        set({ ...base, ...next })
    }
  }

  /** Stops the running flow; its request stays stored while the wallet may still answer it. */
  function stop(): void {
    login?.dispose()
    login = null
    latest = null
    renewFor = undefined
    hint = undefined
  }

  /** Ends the flow: the host hears it is idle. */
  function reset(): void {
    stop()
    set({ flow: ++flow, renew: false, phase: 'idle' })
  }

  return {
    state: (): AppConnectFlowDTO => state,

    /** The identity the running flow renews, if it is a renewal. */
    renewing: (): string | undefined => renewFor,

    /** The only identity the running flow accepts, if it names one. */
    hint: (): string | undefined => hint,

    /**
     * Starts a sign-in, resuming the stored request of the same kind unless
     * `fresh`. With `identityHint` only that identity may answer: a renewal
     * (`renew`), or an account signed in again. Resolves once the request is
     * ready (or unavailable).
     */
    async start(input: { identityHint?: string; renew?: boolean; fresh?: boolean; returnTo: unknown }): Promise<AppConnectFlowDTO> {
      if (!isAppConnectBuild()) throw new RpcError('This network signs in with the wallet key exchange', 'NOT_SUPPORTED')
      const returnTo = checkReturn(input.returnTo)
      stop()
      const id = ++flow
      const pins = appConnectPins()
      // An App Connect build without its pinned anchor and group (web: "not-configured").
      if (!pins) {
        set({ flow: id, renew: input.renew === true, phase: 'unavailable', reason: 'not-configured' })
        return state
      }
      hint = input.identityHint
      renewFor = input.renew ? input.identityHint : undefined
      const instance = new AppConnectLogin({
        pins,
        network: appConnectSessions.network(),
        carriers: APP_CONNECT_CARRIERS,
        port: appConnectPlatformPort,
        // Proved again before every sign-in, so a group widened since boot blocks it.
        trust: () => appConnectSessions.trust({ fresh: true }),
        connectionId: () => appConnectSessions.connectionId(),
        records: recordsFor({ identityHint: input.identityHint, renew: input.renew }),
        origin: WEB_ORIGIN,
        basePath: returnTo.webBasePath,
        callbackUrl: (hash) => appConnectReturnUrl(returnTo, hash),
        onError: (message, error) => logger.warn(message, error),
        // A signed-out request is marked opened last once it is chosen, before the wallet can see it; without the
        // mark a kill while the wallet answers could resume the other one, so none is handed out. A renewal waits
        // for the host too: the wallet supersedes the old keys as it answers.
        beforeHandout: input.renew
          ? async (current) => { await options.durable?.(); return current() }
          : (current) => markActiveSignIn(slotOf(input) ?? 'login', current, options.durable),
      })
      login = instance
      instance.subscribe((next) => publish(id, instance, next))
      await instance.start({ identityHint: input.identityHint, fresh: input.fresh })
      return state
    },

    /** Poll now (the app came back, or the wallet's return link). A link for another request changes nothing. */
    pollNow(requestHash?: string): boolean {
      if (!login || (requestHash !== undefined && requestHash !== login.requestHashHex())) return false
      login.pollNow()
      return true
    },

    async checkAgain(): Promise<void> {
      await login?.checkAgain()
    },

    /** "That's not me": forget every answer and the request, and show a new code. */
    async reject(): Promise<void> {
      await login?.reject()
    },

    /** Abandons the flow and forgets its request and any verified answer. */
    cancel(): void {
      login?.finish()
      reset()
    },

    /**
     * Takes the verified grant of `identityId`; the flow ends and forgets
     * everything else. The caller adopts the grant, which wipes its keys.
     */
    accept(identityId: string): AppConnectGrant | null {
      const grant = login?.accept(identityId) ?? null
      reset()
      return grant
    },

    /** Forgets the stored request of this kind (see `pending`) without a running flow. */
    async forget(kind: AppConnectRequestKind): Promise<void> {
      if (!isAppConnectBuild() || !appConnectPins()) return
      const record = await loadRequest(kind)
      if (record) await recordsFor(kind).clear(record)
    },

    /** Deletes the stored request of this kind by name, unread: one in an account bucket this boot did not load. */
    async drop(kind: AppConnectRequestKind): Promise<void> {
      if (!isAppConnectBuild() || !appConnectPins()) return
      await appConnectSessions.keyStore().deleteSecret(appConnectSessions.network(), slotName(kind))
    },

    /**
     * Whether a request of this kind is still stored and answerable (the app
     * was killed while the wallet was open).
     */
    async pending(kind: AppConnectRequestKind): Promise<boolean> {
      if (!isAppConnectBuild() || !appConnectPins()) return false
      return (await loadRequest(kind)) !== null
    },

    /**
     * The sign-in a signed-out launch should resume, if one is stored: a
     * plain one (`reauth: null`), or signing `reauth` in again. When both
     * are, the one opened last (the newer one if that is unknown). Throws
     * when a slot or the mark cannot be read: that is no answer, not an empty slot.
     */
    async pendingSignIn(): Promise<{ reauth: string | null } | null> {
      if (!isAppConnectBuild() || !appConnectPins()) return null
      const plain = await loadRequest({}, true)
      const again = await requestRecordsFor(REAUTH_SLOT).loadStrict()
      const reauth = again?.identityHint
      if (!again || reauth === undefined) return plain ? { reauth: null } : null
      if (!plain) return { reauth }
      const active = await activeSignIn()
      const againLast = active === null ? again.createdAt > plain.createdAt : active === REAUTH_SLOT
      return againLast ? { reauth } : { reauth: null }
    },
  }
}
