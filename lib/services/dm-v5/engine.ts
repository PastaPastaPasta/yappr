/**
 * The DM v5 engine: one per signed-in identity. It owns the runtime context,
 * runs the §6.3 loop on its cadence (every 30 s, every few seconds while a
 * thread is open, once on open), serialises every chain operation, and
 * exposes plain, base58-keyed views for the UI.
 *
 * It never touches the SDK directly: it is handed a `DmChain`.
 */

import { pollDelay } from '@/lib/poll-scheduling'
import bs58 from 'bs58'
import { hexToBytes } from '@/lib/bytes'
import type { IdentityId, RetentionSetting } from '@/lib/dm/types'
import { logger } from '@/lib/logger'
import {
  isMember,
  members,
  newestText,
  timeline,
  unreadCount,
  type Conv,
  type GroupConv,
  type HeldMessage,
} from './conversation'
import { attachSaved, createContext, isMe, isUnreachable, recheckUnreachable, type DmContext } from './context'
import { ensureStarted, openDirect } from './directs'
import { applyGroups } from './group-apply'
import { addMember, createGroup, endGroup, leaveGroup, removeMember, renameGroup, resendKeys } from './groups'
import { LocalCache } from './local-cache'
import { pollOnce } from './loop'
import { pollStreams, runDeferred } from './poller'
import { recoverLostState, type RecoveryProgress } from './recovery'
import type { Scheduler } from './self-state-store'
import { sendContent } from './sender'
import { SWEEP_INTERVAL_MS, sweep } from './sweep'
import type { BeforeBroadcast, DmChain, KeyValueStore } from './types'
import { hexId, pointerKey, splitText, type Exclusive } from './util'

export const BACKGROUND_POLL_MS = 30_000
export const OPEN_POLL_MS = 4_000

// ---------------------------------------------------------------------------
// Views

export interface MessageView {
  /** Stable per message: sender, epoch, week and index. */
  id: string
  senderId: string
  text: string
  /** Block time: the order of messages. */
  createdAt: number
  /** The time to show: `createdAt`, or for my message sent this session the device's send time (`HeldMessage.sentAt`). */
  shownAt: number
  own: boolean
  pending: boolean
}

export interface ConversationView {
  /** `d:<hex peer>` or `g:<hex owner>:<hex gid>`: stable across reloads. */
  key: string
  kind: 'direct' | 'group'
  /** Peer id for a 1:1; owner id for a group. */
  peerId: string
  name: string
  memberIds: string[]
  isOwner: boolean
  lastMessage: MessageView | null
  lastActivity: number
  unread: number
  hidden: boolean
  /** Newly found conversation that could not be saved (the self-state cap). */
  unsaved: boolean
  /** Groups: the roster never opened with the keys I hold (ask the owner to resend keys). */
  unreadable: boolean
  /** I was removed, or I left and the owner has not removed me yet (§6.4): either way I can no longer send. */
  removed: boolean
  ended: boolean
  blocked: boolean
  /** Opened in the UI but nothing sent yet. */
  draft: boolean
  /** A 1:1 whose peer was looked up and has no encryption key (hasn't set up messaging): nothing can be sent until they do. */
  unreachable: boolean
}

export interface EngineSnapshot {
  ready: boolean
  conversations: ConversationView[]
  unreadTotal: number
  capReached: boolean
  retention: RetentionSetting
  blocked: string[]
  recovery: RecoveryProgress | null
  error: string | null
  /** The one-time §10 notice about earlier (v3/v4) conversations was dismissed on this device. */
  migrationNoticeSeen: boolean
}

// ---------------------------------------------------------------------------

export interface EngineOptions {
  chain: DmChain
  identityId: IdentityId
  encPriv: Uint8Array
  kv: KeyValueStore
  /** Storage key for the per-device cache. */
  cacheKey: string
  scheduler?: Scheduler
}

export class DmEngine {
  readonly ctx: DmContext
  private listeners = new Set<() => void>()
  private queue: Promise<unknown> = Promise.resolve()
  private started = false
  private stopped = false
  /** Polling is off until `resume()` (a mobile app in the background); calls still run. */
  private paused = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private openKey: string | null = null
  private recovery: RecoveryProgress | null = null
  private error: string | null = null
  private snapshot: EngineSnapshot | null = null
  private sweeping = false
  private pollFailures = 0
  private pollPromise: Promise<void> | null = null

  constructor(options: EngineOptions) {
    this.ctx = createContext({
      chain: options.chain,
      identityId: options.identityId,
      encPriv: options.encPriv,
      cache: new LocalCache(options.kv, options.cacheKey),
      scheduler: options.scheduler,
      changed: () => this.emit(),
    })
    const { store } = this.ctx
    store.onMerged = () => {
      this.run(() => attachSaved(this.ctx)).catch((error) => logger.warn('DM v5: resync after merge failed:', error))
    }
    // Coalesced saves go through the queue too, so they never race a send for the identity nonce.
    store.runSave = this.exclusive
  }

  // -------------------------------------------------------------------------
  // Subscription (useSyncExternalStore-compatible)

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): EngineSnapshot => {
    if (!this.snapshot) this.snapshot = this.buildSnapshot()
    return this.snapshot
  }

  private emit(): void {
    this.snapshot = null
    this.ctx.cache.persist()
    this.listeners.forEach((listener) => listener())
  }

  /** Serialise every chain operation: the loop and user actions share streams and self-state. */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task)
    this.queue = result.catch(() => undefined)
    return result.finally(() => this.emit())
  }

  private readonly exclusive: Exclusive = (task) => this.run(task)

  // -------------------------------------------------------------------------
  // Lifecycle

  /**
   * Load the self-state and start polling. A failed load (a DAPI timeout) is
   * reported and retried by the next poll rather than stopping the engine.
   */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    if (!this.paused) await this.tick(true)
  }

  /** The first successful load: the saved conversations, and recovery when the state is lost (§9). */
  private async ensureLoaded(): Promise<void> {
    const { store } = this.ctx
    if (store.status !== 'idle') return
    const status = await store.load()
    let lost = status !== 'loaded' && status !== 'missing'
    if (status === 'missing') {
      try {
        lost = await this.ctx.chain.hasWritten()
      } catch (error) {
        // Unknown whether this identity ever wrote: a state saved now would skip recovery for good.
        store.unload()
        throw error
      }
    }
    if (lost) store.keepMessagesUntilChosen()
    this.ctx.scanCursor = store.state.inviteScanCursor
    await attachSaved(this.ctx)
    for (const block of this.ctx.cache.blocks()) {
      const id = hexToBytes(block.id)
      if (id.length === 32) store.restoreBlock({ id, blocked: block.blocked, changedAt: block.changedAt })
    }
    this.restorePositions()
    // The user has written DM v5 documents but has no readable self-state: rebuild (§9).
    if (lost) this.startRecovery()
    // An edit the last page did not live to save is saved now (§5.5); recovery saves what it rebuilt itself.
    if (!this.recovery && store.isDirty) this.saveNow('edits from the last visit')
  }

  /**
   * Re-apply this device's read and hidden positions (the local cache keeps
   * them, because a save started as the page closes never finishes). Positions
   * only move forward, so one already saved changes nothing. Runs after every
   * poll too, for conversations found again from their invite.
   */
  private restorePositions(): void {
    for (const conv of Array.from(this.ctx.convs.values())) {
      const positions = this.ctx.cache.positions(conv.key)
      if (positions) this.ctx.store.touch(conv.entry, positions)
    }
  }

  /** Keep a conversation's positions in the local cache, so a reload before the save keeps them. */
  private notePositions(conv: Conv): void {
    this.ctx.cache.notePositions(conv.key, conv.entry.readAt, conv.entry.hiddenAt)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.ctx.store.cancelTimer()
  }

  /**
   * Stop polling until `resume()`: no poll or sweep starts on its own. Calls
   * made meanwhile (a send, a save) still run. For an app whose process
   * keeps running in the background (Android), which must not poll there.
   */
  pause(): void {
    this.paused = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** Poll now, and on the cadence again, after `pause()`. */
  resume(): Promise<void> {
    if (!this.paused) return this.pollPromise ?? Promise.resolve()
    this.paused = false
    return this.tick(true)
  }

  /** Save pending self-state edits now (page hidden or closed, §5.5), on the queue. */
  flush(): Promise<boolean> {
    return this.run(() => this.ctx.store.flush()).catch((error) => {
      logger.warn('DM v5 self-state flush failed:', error)
      return false
    })
  }

  private schedule(): void {
    if (this.stopped || this.paused) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.tick(true).catch((error) => logger.warn('DM v5 poll failed:', error))
    }, pollDelay(this.openKey ? OPEN_POLL_MS : BACKGROUND_POLL_MS, this.pollFailures))
  }

  /** Explicit checks get a fresh poll; lifecycle/cadence calls share pending work. */
  tick(automatic = false): Promise<void> {
    if (this.pollPromise) {
      return automatic ? this.pollPromise : this.pollPromise.then(() => this.tick())
    }
    this.pollPromise = this.poll(automatic)
    return this.pollPromise
  }

  private async poll(automatic: boolean): Promise<void> {
    try {
      const polled = await this.run(async () => {
        // A foreground catch-up may wait behind a send/flush while the tab hides again.
        if (automatic && this.paused) return false
        await this.ensureLoaded()
        if (automatic && this.paused) return false
        try {
          await pollOnce(this.ctx)
        } finally {
          this.restorePositions()
        }
        return true
      })
      if (polled) {
        this.error = null
        this.pollFailures = 0
      }
    } catch (error) {
      this.pollFailures += 1
      this.error = error instanceof Error ? error.message : 'Could not load messages'
      logger.warn('DM v5 poll failed:', error)
    } finally {
      this.pollPromise = null
      this.emit()
      this.schedule()
      this.maybeSweep()
    }
  }

  /** At most once a day: plan on the queue, then delete one message per queued task (each is a write). */
  private maybeSweep(): void {
    const { ctx } = this
    if (this.sweeping || this.stopped || this.paused || this.recovery || ctx.store.status === 'idle' || !ctx.chain.canWrite()) return
    if (ctx.store.state.settings.retention === 'never') return
    if (ctx.chain.now() - ctx.cache.lastSweep < SWEEP_INTERVAL_MS) return
    this.sweeping = true
    sweep(ctx, this.exclusive, () => this.stopped)
      .then((deleted) => {
        if (deleted > 0) logger.info(`DM v5 sweep reclaimed ${deleted} message(s)`)
      })
      .catch((error) => logger.warn('DM v5 sweep failed:', error))
      .finally(() => {
        this.sweeping = false
        this.emit()
      })
  }

  private startRecovery(): void {
    if (this.recovery) return
    this.recovery = { phase: 'invites', done: 0, total: 0, found: 0 }
    recoverLostState(
      this.ctx,
      this.exclusive,
      (progress) => {
        this.recovery = progress.phase === 'done' ? null : progress
        this.emit()
      },
      () => this.stopped
    ).catch((error) => logger.warn('DM v5 recovery failed:', error))
  }

  // -------------------------------------------------------------------------
  // Views

  private convByKey(key: string): Conv {
    const conv = this.ctx.convs.get(key)
    if (!conv) throw new Error('Conversation not found')
    return conv
  }

  private isBlockedId = (id: IdentityId): boolean => this.ctx.store.isBlocked(id)

  private messageView(held: HeldMessage): MessageView | null {
    if (held.content.type !== 'text') return null
    return {
      id: pointerKey(held.sender, held.pointer),
      senderId: bs58.encode(held.sender),
      text: held.content.text,
      createdAt: held.createdAt,
      shownAt: held.sentAt ?? held.createdAt,
      own: isMe(this.ctx, held.sender),
      pending: held.local === true,
    }
  }

  private conversationView(conv: Conv): ConversationView | null {
    const { ctx } = this
    const visible = (held: { sender: IdentityId }) => !this.isBlockedId(held.sender)
    const last = newestText(conv, visible)
    const lastActivity = last?.createdAt ?? conv.entry.readAt
    const blocked = conv.kind === 'direct' && this.isBlockedId(conv.peer)
    const hidden = conv.entry.hiddenAt > 0 && timeline(conv)
      .filter(message => message.content.type === 'text' && visible(message))
      .every(message => ctx.cache.wasHidden(conv.key, hexId(message.sender), message.pointer, conv.entry.hiddenAt) ?? message.createdAt <= conv.entry.hiddenAt)
    if (conv.kind === 'direct') {
      if (conv.draft && this.openKey !== conv.key) return null
      // A 1:1 that holds only grants stays out of the inbox (the group shows instead) until its first text (§6.2).
      const onlyGrants = !last && !ctx.cache.hasText(conv.key) && Array.from(conv.held.values()).some((m) => m.content.type === 'grant')
      if (onlyGrants) return null
    } else if (ctx.cache.hasLeft(conv.key) && (conv.removed || !isMember(conv, ctx.me.id, ctx.me.id))) {
      return null
    }
    const memberIds = members(conv, ctx.me.id).map((id) => bs58.encode(id))
    return {
      key: conv.key,
      kind: conv.kind,
      peerId: bs58.encode(conv.kind === 'direct' ? conv.peer : conv.owner),
      name: conv.kind === 'group' ? conv.lastRoster?.name ?? '' : '',
      memberIds,
      isOwner: conv.kind === 'group' && isMe(ctx, conv.owner),
      lastMessage: last ? this.messageView(last) : null,
      lastActivity: lastActivity || 0,
      unread: blocked ? 0 : unreadCount(conv, ctx.me.id, this.isBlockedId),
      hidden,
      unsaved: conv.kind === 'direct' ? !conv.draft && !ctx.store.isSaved(conv.entry) : !ctx.store.isSaved(conv.entry),
      unreadable: conv.kind === 'group' && conv.unreadable,
      removed: conv.kind === 'group' && (conv.removed || ctx.cache.hasLeft(conv.key)),
      ended: conv.kind === 'group' && conv.ended,
      blocked,
      draft: conv.kind === 'direct' && conv.draft,
      unreachable: conv.kind === 'direct' && isUnreachable(ctx, conv),
    }
  }

  private buildSnapshot(): EngineSnapshot {
    const conversations = Array.from(this.ctx.convs.values())
      .map((conv) => this.conversationView(conv))
      .filter((view): view is ConversationView => view !== null)
      .sort((a, b) => b.lastActivity - a.lastActivity)
    return {
      ready: this.ctx.store.status !== 'idle',
      conversations,
      unreadTotal: conversations.filter((c) => !c.hidden).reduce((total, c) => total + c.unread, 0),
      capReached: this.ctx.store.capReached,
      retention: this.ctx.store.state.settings.retention,
      blocked: this.ctx.store.blockedIds().map((id) => bs58.encode(id)),
      recovery: this.recovery,
      error: this.error,
      migrationNoticeSeen: this.ctx.cache.migrationNoticeSeen,
    }
  }

  messages(key: string): MessageView[] {
    const conv = this.ctx.convs.get(key)
    if (!conv) return []
    return timeline(conv)
      .filter((held) => !this.isBlockedId(held.sender) || isMe(this.ctx, held.sender))
      .map((held) => this.messageView(held))
      .filter((view): view is MessageView => view !== null)
  }

  // -------------------------------------------------------------------------
  // Actions

  /** Open a thread: poll it now and every few seconds, own streams included; resume deferred history. */
  async openConversation(key: string | null): Promise<void> {
    const previous = this.openKey ? this.ctx.convs.get(this.openKey) : null
    if (previous) previous.open = false
    this.openKey = key
    const conv = key ? this.ctx.convs.get(key) : null
    if (!conv) {
      this.schedule()
      this.emit()
      return
    }
    conv.open = true
    conv.deepProbe = true
    await this.run(async () => {
      if (conv.kind === 'group') await applyGroups(this.ctx, [conv])
      else await recheckUnreachable(this.ctx, conv)
      await pollStreams(this.ctx, conv)
      await runDeferred(this.ctx, conv)
    })
    this.schedule()
  }

  /**
   * Read my own streams of one conversation now, on the queue, whether or not
   * it is open: for "check again" after a send whose result was uncertain.
   */
  async pollOwn(key: string): Promise<void> {
    const conv = this.ctx.convs.get(key)
    if (!conv) return
    await this.run(async () => {
      const probing = conv.probeOwn
      conv.probeOwn = true
      try {
        await pollStreams(this.ctx, conv)
      } finally {
        conv.probeOwn = probing
      }
    })
  }

  /** Mark everything up to the newest message read (§5.5: coalesced into the next self-state save). */
  markRead(key: string): void {
    const conv = this.ctx.convs.get(key)
    if (!conv) return
    const newest = timeline(conv).at(-1)
    if (newest) this.ctx.store.touch(conv.entry, { readAt: newest.createdAt })
    this.notePositions(conv)
    this.emit()
  }

  /** Save an explicit choice (block, delete, leave) now rather than on the coalescing timer (§5.5). */
  private saveNow(what: string): void {
    this.flush().catch((error) => logger.warn(`DM v5: saving ${what} failed:`, error))
  }

  /**
   * Whether `peerId` can be messaged: true with an encryption key, false when
   * the lookup found none (they haven't set up messaging), null when it failed.
   * A fresh read that leaves the conversation-key cache to the serialized
   * paths: a key found here only clears a cached "no key", so the next lookup
   * (starting the chat, or the retry for an attached conversation) installs it.
   */
  async canMessage(peerId: string): Promise<boolean | null> {
    const peer = bs58.decode(peerId)
    let key: Uint8Array | null
    try {
      key = await this.ctx.chain.encryptionKey(peer)
    } catch (error) {
      logger.debug('DM v5: encryption key lookup failed:', error)
      return null
    }
    if (!key) return false
    const cacheKey = hexId(peer)
    if (this.ctx.peerKeys.get(cacheKey) === null) this.ctx.peerKeys.delete(cacheKey)
    return true
  }

  /** Open (without writing anything) a 1:1 with `peerId`. Returns its key. */
  async startDirect(peerId: string): Promise<string> {
    const peer = bs58.decode(peerId)
    const conv = await this.run(() => openDirect(this.ctx, peer))
    return conv.key
  }

  /**
   * Send text, split into messages of at most one size class (§5.7).
   * `beforeBroadcast` runs just before each of this send's broadcasts (a new
   * conversation's invite, each message broadcast), never before another
   * operation's; throwing refuses that broadcast and fails the send.
   * `afterSettled` runs once each of them is settled (the conversation
   * started, a message held), with how many of this send's messages are held
   * so far: until it does, the latest broadcast may still land. A send that
   * fails with every broadcast settled sent its first `held` messages, and
   * none of the rest.
   */
  async send(
    key: string,
    text: string,
    options: { beforeBroadcast?: BeforeBroadcast; afterSettled?: (held: number) => void } = {}
  ): Promise<void> {
    const conv = this.convByKey(key)
    const pieces = splitText(text.trim())
    if (pieces.length === 0) return
    const { beforeBroadcast, afterSettled } = options
    await this.run(async () => {
      if (conv.kind === 'direct') {
        if (this.ctx.store.isBlocked(conv.peer)) throw new Error('Unblock this person to message them.')
        await ensureStarted(this.ctx, conv, { beforeBroadcast })
        afterSettled?.(0)
      }
      for (const [index, text] of pieces.entries()) {
        await sendContent(this.ctx, conv, { type: 'text', text }, beforeBroadcast)
        afterSettled?.(index + 1)
      }
    })
  }

  /** "Hide conversation": hide it until a newer message arrives (§5.5). Positions only move forward, so there is no un-hide. */
  hide(key: string): void {
    const conv = this.convByKey(key)
    const newest = timeline(conv).at(-1)
    // Hidden up to the newest message held: anything newer, even one already on its way, un-hides it.
    const at = newest?.createdAt ?? this.ctx.chain.now()
    this.ctx.cache.hideThroughHeads(conv.key, Math.max(at, conv.entry.hiddenAt))
    this.ctx.store.touch(conv.entry, { hiddenAt: at, readAt: newest?.createdAt ?? 0 })
    this.notePositions(conv)
    this.emit()
    this.saveNow('the hidden conversation')
  }

  /**
   * Block or unblock `peerId`, stamped no earlier than `notBefore` (e.g. the
   * account block this follows, read with a clock ahead of this one), so a
   * later choice here is stamped after it.
   */
  setBlocked(peerId: string, blocked: boolean, notBefore = 0): void {
    const entry = this.ctx.store.setBlocked(bs58.decode(peerId), blocked, Math.max(this.ctx.chain.now(), notBefore))
    this.ctx.cache.noteBlock({ id: hexId(entry.id), blocked: entry.blocked, changedAt: entry.changedAt })
    this.emit()
    this.saveNow(blocked ? 'the block' : 'the unblock')
  }

  setRetention(retention: RetentionSetting): void {
    this.ctx.store.setRetention(retention, this.ctx.chain.now())
    this.emit()
    this.flush().catch((error) => logger.warn('DM v5: saving retention failed:', error))
  }

  async createGroup(name: string, memberIds: string[]): Promise<{ key: string; failed: string[] }> {
    const created = await this.run(() => createGroup(this.ctx, name, memberIds.map((id) => bs58.decode(id))))
    return { key: created.conv.key, failed: created.failed.map((id) => bs58.encode(id)) }
  }

  private group(key: string): GroupConv {
    const conv = this.convByKey(key)
    if (conv.kind !== 'group') throw new Error('Not a group')
    return conv
  }

  addMember(key: string, memberId: string): Promise<void> {
    return this.run(() => addMember(this.ctx, this.group(key), bs58.decode(memberId)))
  }

  removeMember(key: string, memberId: string): Promise<void> {
    return this.run(() => removeMember(this.ctx, this.group(key), bs58.decode(memberId)))
  }

  renameGroup(key: string, name: string): Promise<void> {
    return this.run(() => renameGroup(this.ctx, this.group(key), name))
  }

  endGroup(key: string): Promise<void> {
    return this.run(() => endGroup(this.ctx, this.group(key)))
  }

  resendKeys(key: string, memberId: string): Promise<void> {
    return this.run(() => resendKeys(this.ctx, this.group(key), bs58.decode(memberId)))
  }

  async leaveGroup(key: string): Promise<void> {
    const conv = this.group(key)
    await this.run(() => leaveGroup(this.ctx, conv))
    this.ctx.cache.noteLeft(conv.key)
    this.ctx.store.touch(conv.entry, { hiddenAt: this.ctx.chain.now() })
    this.notePositions(conv)
    this.emit()
    this.saveNow('leaving the group')
  }

  dismissMigrationNotice(): void {
    this.ctx.cache.migrationNoticeSeen = true
    this.emit()
  }
}
