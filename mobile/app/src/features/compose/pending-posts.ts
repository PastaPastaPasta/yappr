import type { AuthorDTO, ContentCreatedEvent, DraftDTO, PostDTO, ProfileDTO, TargetRef, ThreadReplyDTO, WriteTicket } from '@engine/api';
import { parse, stringify } from '@engine/protocol/codec';
import type { Query } from '@tanstack/react-query';
import { router } from 'expo-router';
import { create } from 'zustand';

import { engine, engineSupervisor } from '~/engine';
import { appendLog, errorMessage } from '~/engine/logs';
import { onEngineEvent } from '~/data/events';
import { forgetBlogDrafts } from '~/features/blog/blog-writes';
import { forgetDmDrafts } from '~/features/messages/drafts';
import { forgetDeliveredFiles } from '~/features/store/delivered-files';
import { feedFailureText } from '~/features/private-feed/private-feed-data';
import { queryKeys } from '~/data/keys';
import { EMPTY_VIEWER, holdOwnQuote, updateCachedPosts, useRemovedPosts, type CachedPost } from '~/data/optimistic';
import { reconcile, stopReconciling, ticketJob, useReconcileStore } from '~/data/reconcile';
import { getCapabilities, useSessionStore } from '~/data/session';
import { abandonCutShort, noteTicket, recheckWrite, runWrite, writeFailureText, type WriteSpec } from '~/data/writes';
import { queryClient } from '~/state/query-client';
import { syncStorage } from '~/state/storage';
import { toast } from '~/ui/toast';
import type { WriteState as CardWriteState, WriteStatusProps } from '~/ui/WriteStatus';

import {
  deleteDraft,
  forgetDrafts,
  isDraftSlotHeld,
  loadDraft,
  saveDraft,
  type ComposeContext,
  type ComposeDraft,
  type DraftPart,
} from './drafts';

/**
 * Posts on their way to the chain (PRD COMP-10, PD-3). Compose closes on
 * Post; from then on the post lives here: an optimistic card at the top of
 * the Home feeds and the author's profile (a reply: under its parent in the
 * thread), with the write-status row in place of the action bar.
 *
 * The entry is the source of truth, kept in MMKV so a card survives a kill:
 * every cached list it belongs to gets the card back whenever it loads or
 * refetches, until the ticket confirms (the card becomes the real post) or
 * the user takes it back with Edit. A failed post's text returns to its
 * draft (PRD G-4).
 *
 * A post whose outcome is unknown (the network's answer timed out, a restart
 * cut the call short) still reads "Posting…": the reconciler checks it
 * (`data/reconcile.ts`), and the card changes only once it landed, is proved
 * absent ("Couldn't post · Retry · Edit"), or the checks ran out ("Couldn't
 * confirm · Edit", never a blind Retry).
 */

export interface PendingPost {
  /** The optimistic card's id (`pending-…`); never sent anywhere. */
  localId: string;
  identityId: string;
  context: ComposeContext;
  /** What was submitted: only parts with content, `resume` aligned with them. */
  draft: DraftDTO;
  /** The optimistic card: the first part still to post. */
  post: PostDTO;
  /** Where the card shows: Home and the profile, under its parent in a thread, or nowhere (a resumed thread). */
  placement: 'feed' | 'thread' | 'none';
  ticketId: string | null;
  /** The last ticket seen. */
  ticket: WriteTicket | null;
  /** The engine refused the call itself (no ticket): nothing was sent. */
  refused: boolean;
  /**
   * The call was cut short (an engine restart or timeout, or the app was
   * killed) before it named its ticket: it may have gone out. Followed again
   * once the engine shows a ticket that matches it, never re-sent.
   */
  orphaned?: boolean;
  /**
   * An orphan the reconciler found no ticket for, once any ticket its call
   * made would show: the engine persists a ticket before it sends anything,
   * so the call never ran and nothing went out ("Couldn't post · Retry").
   */
  lost?: boolean;
  /**
   * The reconciler's automatic checks ran out with the outcome still unknown:
   * the card reads "Couldn't confirm · Edit", its text back in compose with
   * the parts known to have posted kept posted. Never Retry: it may have
   * landed. Checks go on (foreground, reads), so it may still settle.
   */
  unprovable?: boolean;
  /** When the last call went out (a retry's republish is later than `createdAt`). */
  submittedAt?: number;
  createdAt: number;
  /**
   * When the ticket confirmed. The entry then holds the real post for a
   * while, so a list that refetches before the chain's indexes show it
   * (a read a second after the confirm can miss it) still keeps it on top.
   */
  confirmedAt?: number;
  /**
   * The card's real id, learned from `content.created` before the ticket
   * names it (a thread's first part lands while the rest still post): the
   * real post then carries the write status instead of a second card.
   */
  adoptedId?: string;
  /**
   * A private post, or a reply in a private thread: its text stays in memory,
   * never on the device (MMKV is not encrypted). A kill forgets it; the
   * engine's ticket still settles it.
   */
  private?: true;
}

/** How long a confirmed post stays pinned in the lists it was put in. */
const PIN_MS = 2 * 60_000;

interface PendingState {
  entries: Record<string, PendingPost>;
}

const STORAGE_KEY = 'yappr.compose.pending';

function restore(): Record<string, PendingPost> {
  try {
    const raw = syncStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (parse(raw) as Record<string, PendingPost>) : {};
    // A post killed between submit and the engine's answer never got its ticket id: it may or may
    // not have gone out, so the reconciler looks for its ticket (`followOrphan`); it is never re-sent.
    for (const entry of Object.values(parsed)) {
      if (!entry.ticketId && !entry.refused && !entry.confirmedAt) entry.orphaned = true;
    }
    return parsed;
  } catch {
    return {};
  }
}

export const usePendingPosts = create<PendingState>()(() => ({ entries: restore() }));

usePendingPosts.subscribe(({ entries }) => {
  // Private text never reaches the device's storage (`PendingPost.private`).
  const kept = Object.fromEntries(Object.entries(entries).filter(([, entry]) => !entry.private));
  if (Object.keys(kept).length === 0) syncStorage.removeItem(STORAGE_KEY);
  else syncStorage.setItem(STORAGE_KEY, stringify(kept));
});

const getEntry = (localId: string): PendingPost | undefined => usePendingPosts.getState().entries[localId];

function patchEntry(localId: string, patch: Partial<PendingPost>): void {
  usePendingPosts.setState(({ entries }) => {
    const entry = entries[localId];
    return entry ? { entries: { ...entries, [localId]: { ...entry, ...patch } } } : { entries };
  });
}

function dropEntry(localId: string): void {
  usePendingPosts.setState(({ entries }) => {
    const { [localId]: _dropped, ...rest } = entries;
    return { entries: rest };
  });
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/**
 * Part index → the id it was posted under: the submitted `resume`, then what
 * the ticket names. A document the engine proved absent (a retryable
 * ticket's unconfirmed one, which `writes.retry` drops too) never landed.
 */
export function postedIds(entry: PendingPost): (string | null)[] {
  const posted = entry.draft.parts.map((_, i) => entry.draft.resume?.postedIds[i] ?? null);
  const ticket = entry.ticket;
  for (const doc of ticket?.documents ?? []) {
    if (ticket?.retryable && !doc.confirmed) continue;
    if (doc.action === 'create' && doc.part !== undefined && doc.part < posted.length) posted[doc.part] = doc.id;
  }
  return posted;
}

/**
 * A failure that may have landed anyway (a transport error after the
 * broadcast): never re-sent. The engine's check only looks at unconfirmed
 * tickets, so it can never settle this one: Edit is offered at once.
 */
const mayHaveLanded = (ticket: WriteTicket | null) =>
  ticket?.state === 'failed' && !ticket.retryable && ticket.error?.outcome === 'unknown';

/**
 * The engine's call for the post still runs past its deadline (a DAPI stall):
 * it may still land, and its answer will settle the card. Waiting does tell.
 */
const stillSending = (entry: PendingPost) => entry.ticket?.error?.code === 'STILL_SENDING';

/**
 * Where a post stands, before the card words it: on its way (`working`),
 * may have landed but not proved either way (`unsettled`: an engine restart,
 * a timeout, a call that has not answered for a minute, a part whose id lib
 * never said), refused or proved absent (`failed`), or landed (`done`).
 */
type Phase = 'working' | 'unsettled' | 'failed' | 'done';

function phaseOf(entry: PendingPost): Phase {
  const ticket = entry.ticket;
  if (entry.confirmedAt) return 'done';
  if (entry.refused) return 'failed';
  if (!entry.ticketId && entry.orphaned) return entry.lost ? 'failed' : 'unsettled';
  if (!ticket || ticket.state === 'pending') return 'working';
  if (mayHaveLanded(ticket)) return 'unsettled';
  if (ticket.state === 'failed' || (ticket.state === 'unconfirmed' && ticket.retryable)) return 'failed';
  if (ticket.state === 'unconfirmed') return 'unsettled';
  return 'done';
}

/**
 * The write-status row for an entry (UX_SPEC §2.4.11); null once confirmed.
 * A post that may have landed reads "Posting…" while the reconciler checks
 * it (PRD COMP-10, NET-04): the engine looks for it by id or by its text,
 * and only a proved absence offers Retry. Once the automatic checks ran out
 * (never while its call still runs), it reads "Couldn't confirm · Edit", so
 * no card is stuck for good.
 */
export function pendingStatus(entry: PendingPost): CardWriteState | null {
  const total = entry.draft.parts.length;
  const phase = phaseOf(entry);
  if (phase === 'done') return null;
  if (phase === 'failed') {
    const posted = postedIds(entry).filter(Boolean).length;
    return total > 1 && posted > 0 ? { state: 'partial', posted, total } : { state: 'failed' };
  }
  if (phase === 'unsettled' && (entry.unprovable || mayHaveLanded(entry.ticket)) && !stillSending(entry)) {
    return { state: 'unconfirmed' };
  }
  const progress = entry.ticket?.progress;
  return total > 1 && progress
    ? { state: 'threadProgress', index: Math.min(progress.done + 1, total), total }
    : { state: 'posting' };
}

// ---------------------------------------------------------------------------
// The optimistic card in cached lists
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const idOf = (value: unknown) => (isObject(value) && typeof value.id === 'string' ? value.id : undefined);

/** Rebuilds every array in `value` through `edit` (children first); untouched branches keep their identity. */
function mapArrays(value: unknown, edit: (items: unknown[]) => unknown[]): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = mapArrays(item, edit);
      if (next !== item) changed = true;
      return next;
    });
    const edited = edit(changed ? mapped : value);
    return edited !== value || changed ? edited : value;
  }
  if (!isObject(value) || value instanceof Date) return value;
  let next: Json = value;
  for (const [key, child] of Object.entries(value)) {
    const mapped = mapArrays(child, edit);
    if (mapped !== child) {
      if (next === value) next = { ...value };
      next[key] = mapped;
    }
  }
  return next;
}

function setData(query: Query, data: unknown): void {
  if (data === query.state.data) return;
  queryClient.setQueryData(query.queryKey, data, { updatedAt: query.state.dataUpdatedAt });
}

/** Removes the card from every cached query, or swaps it for the real post. */
function replaceInCaches(localId: string, replacement: PostDTO | null): void {
  for (const query of queryClient.getQueryCache().findAll({ queryKey: queryKeys.all })) {
    const data = query.state.data;
    if (data === undefined) continue;
    const next = mapArrays(data, (items) => {
      const index = items.findIndex((item) => idOf(item) === localId);
      if (index < 0) return items;
      const copy = [...items];
      if (!replacement || items.some((item) => idOf(item) === replacement.id)) copy.splice(index, 1);
      else copy[index] = { ...(items[index] as Json), ...replacement };
      return copy;
    });
    setData(query, next);
  }
}

/** Which cached list a query is: `feed.home` (Recent), a profile's Posts tab, or a thread. */
function listKind(key: readonly unknown[]): { kind: 'home' } | { kind: 'profile'; id: string } | { kind: 'thread' } | null {
  const [, , family, a, b, c] = key;
  if (family === 'feed' && a === 'home' && isObject(b) && b.sort === 'recent') return { kind: 'home' };
  if (family === 'profile' && typeof a === 'string' && b === 'posts' && isObject(c) && c.tab === 'posts') {
    return { kind: 'profile', id: a };
  }
  if (family === 'post' && b === 'thread') return { kind: 'thread' };
  return null;
}

interface PagesData {
  pages: { items: unknown[] }[];
}
const isPages = (data: unknown): data is PagesData =>
  isObject(data) && Array.isArray(data.pages) && data.pages.every((p) => isObject(p) && Array.isArray(p.items));

/** A feed or profile's pages with the card first, unless it (or the post it became) is already there. */
function withCardFirst(data: PagesData, card: PostDTO, realId: string | null): PagesData {
  const ids = new Set(data.pages.flatMap((page) => page.items.map(idOf)));
  if (ids.has(card.id) || (realId && ids.has(realId)) || data.pages.length === 0) return data;
  const [first, ...rest] = data.pages;
  return { ...data, pages: [{ ...first, items: [card, ...(first?.items ?? [])] }, ...rest] };
}

interface ThreadData {
  focus: PostDTO | null;
  replies: { items: ThreadReplyDTO[] };
}
const isThread = (data: unknown): data is ThreadData =>
  isObject(data) && 'focus' in data && isObject(data.replies) && Array.isArray(data.replies.items);

/** A thread with the reply under its parent: first among the focus's replies, or just below a listed reply. */
function withReply(thread: ThreadData, card: PostDTO, realId: string | null): ThreadData {
  const items = thread.replies.items;
  if (items.some((r) => r.id === card.id || r.id === realId)) return thread;
  const reply = (depth: 0 | 1): ThreadReplyDTO => ({ ...card, depth, isAuthorThread: false, hiddenReplyCount: 0 });
  let next: ThreadReplyDTO[] | null = null;
  if (thread.focus?.id === card.parentId) next = [reply(0), ...items];
  else {
    const at = items.findIndex((r) => r.id === card.parentId);
    if (at >= 0) next = [...items.slice(0, at + 1), reply(1), ...items.slice(at + 1)];
  }
  return next ? { ...thread, replies: { ...thread.replies, items: next } } : thread;
}

/**
 * The card's real id: the first part's, whether it landed in this call or an
 * earlier one (a refused thread retried with `resume`), else the adopted one.
 */
const firstPostedId = (entry: PendingPost): string | null => postedIds(entry)[0] ?? entry.adoptedId ?? null;

/** Forgets confirmed posts once their pin has run out. */
function prunePinned(now = Date.now()): void {
  const expired = Object.values(usePendingPosts.getState().entries).filter(
    (e) => e.confirmedAt && now - e.confirmedAt > PIN_MS,
  );
  for (const entry of expired) dropEntry(entry.localId);
}

/**
 * Puts each pending card of the signed-in account, and each post confirmed
 * in the last two minutes, into the queries given (default: every cached one).
 */
function placeCards(queries?: Query[]): void {
  prunePinned();
  const viewerId = useSessionStore.getState().session?.identityId;
  const entries = Object.values(usePendingPosts.getState().entries).filter(
    (e) => e.identityId === viewerId && e.placement !== 'none' && (e.confirmedAt || pendingStatus(e) !== null),
  );
  if (entries.length === 0) return;
  for (const query of queries ?? queryClient.getQueryCache().findAll({ queryKey: queryKeys.all })) {
    const list = listKind(query.queryKey);
    let data = query.state.data;
    if (!list || data === undefined) continue;
    // Oldest first, so the newest card ends on top.
    for (const entry of [...entries].sort((a, b) => a.createdAt - b.createdAt)) {
      const realId = firstPostedId(entry);
      if (entry.placement === 'feed' && isPages(data)) {
        if (list.kind === 'home' || (list.kind === 'profile' && list.id === entry.identityId)) {
          data = withCardFirst(data, entry.post, realId);
        }
      } else if (entry.placement === 'thread' && list.kind === 'thread') {
        if (isThread(data)) data = withReply(data, entry.post, realId);
        else if (isObject(data) && Array.isArray(data.pages)) {
          // Infinite thread pages are cumulative: each holds the whole thread.
          const current: unknown[] = data.pages;
          const pages = current.map((page) => (isThread(page) ? withReply(page, entry.post, realId) : page));
          if (pages.some((page, i) => page !== current[i])) data = { ...data, pages };
        }
      }
    }
    setData(query, data);
  }
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

interface PublishVars {
  localId: string;
  /** Re-run the ticket the engine proved did not land (`writes.retry`), instead of publishing anew. */
  retry: boolean;
}

/**
 * Per target count in each query (`field:targetId:queryHash`): for each value
 * a copy shows, the bumps it still holds. A copy at a value with none was
 * read again since, and holds the chain's count instead.
 */
type BumpsByCount = Map<number, Set<symbol>>;
const bumpLedger = new Map<string, BumpsByCount>();

function holdAt(counts: BumpsByCount, count: number, bumps: Iterable<symbol>): void {
  counts.set(count, new Set([...(counts.get(count) ?? []), ...bumps]));
}

/** The parent's reply count or the quoted post's quote count, moved with the post (PRD COMP-03); returns the undo. */
function bumpTarget(entry: PendingPost | undefined): () => void {
  const target = entry?.draft.replyTo ?? entry?.draft.quote;
  if (!entry || !target) return () => undefined;
  const field = entry.draft.replyTo ? 'replies' : 'quotes';
  const ledgerKey = (queryHash: string) => `${field}:${target.id}:${queryHash}`;
  const withCount = (post: CachedPost, count: number) => ({ ...post, stats: { ...post.stats, [field]: Math.max(0, count) } });
  const bump = Symbol(target.id);
  /** Moves each copy's count by `by` where `move` says, rebuilding each query's ledger from the copies it now holds. */
  const rewrite = (by: 1 | -1, move: (held: Set<symbol> | undefined) => boolean, only?: ReadonlySet<string>) => {
    const rebuilt = new Map<string, BumpsByCount>();
    const changed = updateCachedPosts(
      target.id,
      (post, queryHash) => {
        const key = ledgerKey(queryHash);
        const counts = rebuilt.get(key) ?? new Map<number, Set<symbol>>();
        rebuilt.set(key, counts);
        const count = post.stats[field];
        const held = bumpLedger.get(key)?.get(count);
        if (!move(held)) {
          if (held) holdAt(counts, count, held);
          return post;
        }
        const kept = [...(held ?? [])].filter((b) => by > 0 || b !== bump);
        holdAt(counts, count + by, by > 0 ? [...kept, bump] : kept);
        return withCount(post, count + by);
      },
      only,
    );
    for (const [key, counts] of rebuilt) {
      for (const [count, bumps] of counts) if (bumps.size === 0) counts.delete(count);
      if (counts.size > 0) bumpLedger.set(key, counts);
      else bumpLedger.delete(key);
    }
    return changed;
  };
  const changed = rewrite(1, () => true);
  return () => {
    rewrite(-1, (held) => held?.has(bump) === true, changed);
  };
}

const partText = (index: number) => `Post ${index + 1}`;

/** The engine could not read the post's image link (`MEDIA_UNREADABLE`, UX_SPEC §5.4 toast.mediaUnreadable). */
export const MEDIA_UNREADABLE_TEXT = "That image link didn't work. Edit the post to fix or remove it.";

/** The post's failure sentence (UX_SPEC §5.4), for a refusal and a post proved absent alike. */
const POST_FAILED = "Couldn't post. Try again.";

/** Its automatic checks ran out with the outcome still unknown (UX_SPEC §5.4 toast.postUnconfirmed). */
export const POST_UNCONFIRMED_TEXT = "We couldn't confirm your post. Check your profile before posting it again.";

/** Why a quote was refused, by the engine's code: a retry of the same quote fails the same way. */
export const QUOTE_FAILURE_TEXT = {
  DUPLICATE: "You've already reposted or quoted this post. Undo your repost or delete your quote first.",
  GONE: "This post was deleted, so it can't be quoted.",
  PRIVATE: "Private posts can't be quoted.",
  UNCONFIRMED: "The post you're quoting hasn't finished posting yet. Try again in a moment.",
} as const;

/** Posting is still closed (`MODERATION_NOT_SEATED`): the Home banner says when it opens. */
export const POSTING_NOT_OPEN_TEXT = "Posting isn't open yet.";

/** A reply whose parent never showed up (`PARENT_UNCONFIRMED`). */
const REPLY_TARGET_UNCONFIRMED = "The post you're replying to hasn't finished posting yet. Try again in a moment.";

/**
 * "Thread partly posted. Post {n} didn't go through." (UX_SPEC §5.4), or why
 * a reply or quote was refused (its target deleted, private or not posted
 * yet, the quote slot already held). The engine's own reason goes to
 * diagnostics only (`data/writes.ts`), unless its code has mobile copy (out
 * of credits), which then says why instead.
 */
function failureTextFor(ticket: WriteTicket, entry: PendingPost | undefined): string | null {
  if (!entry) return null;
  const code = ticket.error?.code;
  // Posting the same link again fails the same way: say what to fix (QA D-L3a-012).
  if (code === 'MEDIA_UNREADABLE') return MEDIA_UNREADABLE_TEXT;
  // A refused private post or reply: the engine's own sentence, or how to restore the messaging key.
  const privateFeed = feedFailureText(ticket);
  if (privateFeed) return privateFeed;
  // The contract takes no posts until its first moderation team is seated: a retry fails the same way.
  if (code === 'MODERATION_NOT_SEATED') return POSTING_NOT_OPEN_TEXT;
  const raw = ticket.error?.userMessage ?? '';
  const known = ticket.error?.outcome !== 'unknown';
  const gone = code === 'TARGET_GONE' || /not found|deleted/i.test(raw);
  if (entry.draft.replyTo && known) {
    if (gone) return "This post was deleted, so it can't be replied to.";
    if (code === 'PARENT_UNCONFIRMED') return REPLY_TARGET_UNCONFIRMED;
  }
  if (entry.draft.quote && known) {
    // The one repost slot (social v10+): a repost or an earlier quote of this post already holds it.
    if (code === 'DUPLICATE') return QUOTE_FAILURE_TEXT.DUPLICATE;
    if (gone) return QUOTE_FAILURE_TEXT.GONE;
    if (code === 'NOT_SUPPORTED') return QUOTE_FAILURE_TEXT.PRIVATE;
    if (code === 'PARENT_UNCONFIRMED') return QUOTE_FAILURE_TEXT.UNCONFIRMED;
  }
  const total = entry.draft.parts.length;
  const posted = postedIds({ ...entry, ticket });
  const failedAt = posted.findIndex((id) => !id);
  if (total < 2 || failedAt <= 0 || posted.every((id) => !id)) return null;
  const why = writeFailureText(ticket.error, '');
  return `Thread partly posted. ${why || `${partText(failedAt)} didn't go through.`}`;
}

/**
 * A cut-short call's ticket was made by it: a publish for the same target,
 * created as the call reached the engine (just after it was sent, unless
 * the engine was busy: `window` bounds how much later).
 */
const ORPHAN_SKEW_MS = 5_000;
const ORPHAN_WINDOW_MS = 60_000;
function ticketMatches(entry: PendingPost, ticket: WriteTicket, window = ORPHAN_WINDOW_MS): boolean {
  if (ticket.op !== 'post.publish' || (ticket.identityId ?? entry.identityId) !== entry.identityId) return false;
  const sent = entry.submittedAt ?? entry.createdAt;
  const at = new Date(ticket.createdAt).getTime();
  if (at < sent - ORPHAN_SKEW_MS || at > sent + window) return false;
  const want = (entry.draft.replyTo ?? entry.draft.quote)?.id ?? null;
  const got = ticket.target && 'id' in ticket.target ? ticket.target.id : null;
  return want === got;
}

const publishKey = (localId: string) => `publish:${localId}`;

export const publishWrite: WriteSpec<PublishVars> = {
  key: ({ localId }) => publishKey(localId),
  submit: (api, { localId, retry }) => {
    const entry = getEntry(localId);
    if (!entry) return Promise.reject(new Error('This post is no longer pending'));
    return retry && entry.ticketId ? api.writes.retry(entry.ticketId) : api.posts.publish(entry.draft);
  },
  // The target's reply or quote count, in the query cache only (`WriteSpec.reconcile`).
  reconcile: null,
  optimistic: ({ localId }) => bumpTarget(getEntry(localId)),
  failureMessage: POST_FAILED,
  failureText: (ticket, { localId }) => failureTextFor(ticket, getEntry(localId)),
  // An unreadable image link is fixed in compose, never by a retry.
  failureAction: (ticket, { localId }) =>
    ticket.error?.code === 'MEDIA_UNREADABLE' ? { label: 'Edit', onPress: () => editPending(localId) } : null,
  matches: (ticket, { localId }) => {
    const entry = getEntry(localId);
    return entry !== undefined && ticketMatches(entry, ticket);
  },
};

/** The draft a pending post came from, for Edit and for a failure (PRD G-4: text is never lost). */
function draftPartsOf(entry: PendingPost): DraftPart[] {
  const posted = postedIds(entry);
  // The first part landed (`content.created`) though no ticket names it, as after a restart cut the
  // call short: Edit must show it posted, or Post would publish it again (PRD COMP-05).
  if (!posted[0] && entry.adoptedId && !entry.ticket?.retryable) posted[0] = entry.adoptedId;
  return entry.draft.parts.map((part, i) => ({ text: part.text, postedId: posted[i] ?? null }));
}

/** The composer draft a pending post holds, marked as coming from it. */
export function pendingDraft(localId: string): ComposeDraft | null {
  const entry = getEntry(localId);
  if (!entry) return null;
  return {
    context: entry.context,
    parts: draftPartsOf(entry),
    sensitive: entry.draft.sensitive === true,
    mediaUrl: entry.draft.mediaUrl ?? '',
    updatedAt: Date.now(),
    fromPending: entry.localId,
    ...(entry.draft.visibility && entry.draft.visibility !== 'public'
      ? { visibility: entry.draft.visibility, teaser: entry.draft.teaser ?? '' }
      : {}),
  };
}

/**
 * Whether the post's own context has room for its text: no composer open on
 * it (that one would save over it), and no draft there but the one it brought back.
 */
function draftSlotFree(entry: PendingPost): boolean {
  if (isDraftSlotHeld(entry.identityId, entry.context)) return false;
  const existing = loadDraft(entry.identityId, entry.context);
  return !existing || existing.fromPending === entry.localId;
}

/**
 * A failed post's text back in its context's draft (PRD G-4). Never over
 * another draft: then the text stays with the card, and Edit opens it on a
 * slot of its own. Returns whether the draft now holds it.
 */
function returnToDraft(entry: PendingPost): boolean {
  // A private post's text is never saved as a draft: it stays with its card, for Retry or Edit.
  if (entry.private || !draftSlotFree(entry)) return false;
  const draft = pendingDraft(entry.localId);
  if (draft) saveDraft(entry.identityId, draft);
  return draft !== null;
}

/** Submit calls still waiting for their ticket: while one is, a stray ticket may be its own, not an orphan's. */
let submitting = 0;

async function submit(localId: string, retry: boolean): Promise<void> {
  patchEntry(localId, { submittedAt: Date.now() });
  submitting++;
  let result: Awaited<ReturnType<typeof runWrite>>;
  try {
    result = await runWrite(publishWrite, { localId, retry });
  } finally {
    submitting--;
  }
  const entry = getEntry(localId);
  if (!entry) return;
  if (result.status === 'submitted') {
    patchEntry(localId, { ticketId: result.ticket.id, refused: false });
    receiveTicket(result.ticket);
  } else if (result.status === 'unknown' && !retry) {
    // Cut short: it may have run. It waits for its ticket (PRD COMP-10), never re-sent.
    patchEntry(localId, { orphaned: true, lost: false });
    followOrphan(localId);
  } else if (result.status === 'refused' && !retry) {
    // Refused before any ticket: nothing went out.
    patchEntry(localId, { refused: true });
    settleFailure({ ...entry, refused: true });
  }
  adoptOrphans().catch(() => undefined);
}

/**
 * A post that will not land as it stands: its text back to the draft. One
 * with no card (a resumed thread) then goes, its text safe in the draft.
 * When the draft is taken (another draft, or a composer open on it), the text
 * stays with the entry, and one with no card gets one, to Retry or Edit from.
 */
function settleFailure(entry: PendingPost): void {
  if (returnToDraft(entry)) {
    if (entry.placement === 'none') discardPending(entry.localId);
  } else if (entry.placement === 'none') {
    patchEntry(entry.localId, { placement: 'feed' });
    placeCards();
  }
}

export interface PublishInput {
  identityId: string;
  context: ComposeContext;
  /** Every editor part, posted ones included. */
  parts: DraftPart[];
  sensitive: boolean;
  mediaUrl: string | null;
  /** The post replied to or quoted. */
  target: PostDTO | null;
  author: AuthorDTO;
  /** A private post (and its public teaser); public by default. */
  visibility?: 'public' | 'private' | 'private-with-teaser';
  teaser?: string;
  /** A reply compose showed as private (its thread is): the engine posts nothing if that is no longer so. */
  expectInherited?: boolean;
}

const newLocalId = () => `pending-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const targetRef = (post: PostDTO): TargetRef => ({
  id: post.id,
  kind: post.kind,
  ownerId: post.author.id,
  rootPostId: post.rootPostId ?? null,
});

/**
 * Posts what compose holds: the optimistic card appears at once and the
 * write runs in the background (PRD PD-3). Parts without visible text are
 * left out; parts already posted are resumed past, never posted again.
 */
export function publishPost(input: PublishInput, hasContent: (text: string) => boolean): string {
  const parts = input.parts.filter((part) => part.postedId || hasContent(part.text));
  const postedIdList = parts.map((part) => part.postedId);
  const firstOpen = postedIdList.findIndex((id) => !id);
  const { mode } = input.context;
  const target = input.target;
  const localId = newLocalId();
  const reply = mode === 'reply' && target !== null;
  const visibility = input.visibility ?? 'public';
  // A private post or a reply to a private post: its card goes into lists that are kept on the device,
  // so it shows as private, with no text but its public teaser and no image link.
  const isPrivate = visibility !== 'public' || (reply && target.encrypted);
  const media = !isPrivate && firstOpen === 0 && input.mediaUrl ? [{ type: 'image' as const, url: input.mediaUrl }] : [];
  const post: PostDTO = {
    id: localId,
    kind: reply ? 'reply' : 'post',
    author: input.author,
    content: isPrivate
      ? (visibility === 'private-with-teaser' ? (input.teaser ?? '').trim() : '')
      : (parts[firstOpen]?.text ?? '').trim(),
    createdAt: new Date(),
    stats: { likes: 0, reposts: 0, replies: 0, quotes: 0 },
    viewer: EMPTY_VIEWER,
    media,
    sensitive: input.sensitive,
    deleted: false,
    encrypted: isPrivate,
    ...(reply ? { parentId: target.id, rootPostId: target.rootPostId ?? target.id } : {}),
    ...(mode === 'quote' && target ? { quotedPostId: target.id, quoted: target } : {}),
    quotedRemoved: false,
    bareRepost: false,
  };
  const draft: DraftDTO = {
    parts: parts.map((part) => ({ text: part.text })),
    replyTo: reply ? targetRef(target) : null,
    quote: mode === 'quote' && target ? targetRef(target) : null,
    sensitive: input.sensitive,
    // The image went with the first part: a resume past it must not put it on the next one.
    mediaUrl: firstOpen === 0 ? input.mediaUrl || null : null,
    resume: postedIdList.some(Boolean) ? { postedIds: postedIdList } : null,
    ...(visibility !== 'public'
      ? { visibility, teaser: visibility === 'private-with-teaser' ? input.teaser?.trim() : null }
      : {}),
    // A reply to a private post is never kept with its ticket on disk, whatever its thread turns out to be.
    ...(reply && target.encrypted ? { replyToPrivate: true } : {}),
    ...(reply && input.expectInherited ? { expectInherited: true } : {}),
  };
  const entry: PendingPost = {
    localId,
    identityId: input.identityId,
    // A post edited on a slot of its own belongs to its context again.
    context: { mode, targetId: input.context.targetId },
    draft,
    post,
    placement: firstOpen !== 0 ? 'none' : reply ? 'thread' : 'feed',
    ticketId: null,
    ticket: null,
    refused: false,
    createdAt: Date.now(),
    ...(isPrivate ? { private: true } : {}),
  };
  usePendingPosts.setState(({ entries }) => ({ entries: { ...entries, [localId]: entry } }));
  // The draft moves into the pending post; a failure brings it back.
  deleteDraft(input.identityId, input.context);
  placeCards();
  submit(localId, false).catch((error: unknown) => appendLog('warn', 'host', `Publish failed: ${errorMessage(error)}`));
  return localId;
}

/**
 * Whether the engine lists no ticket this orphan's call could have made.
 * The engine persists a ticket before its write sends anything, so then the
 * call never ran: nothing went out. Any later publish for its target counts
 * (a busy engine may take a timed-out call minutes later), as does one that
 * could not be told apart from another orphan's.
 */
function neverTaken(entry: PendingPost, tickets: WriteTicket[]): boolean {
  const followed = new Set(Object.values(usePendingPosts.getState().entries).map((e) => e.ticketId));
  return !tickets.some((ticket) => !followed.has(ticket.id) && ticketMatches(entry, ticket, Infinity));
}

/**
 * `writes.list` shows a confirmed ticket for 10 minutes only: past this, a
 * call's ticket that confirmed may no longer show, so its absence proves
 * nothing.
 */
const LISTED_CONFIRMED_MS = 9 * 60_000;

/**
 * Marks an orphan the engine never took as not sent: its text goes back to
 * the draft, and the card offers Retry and Edit. Only once any ticket its
 * call made would show (a timed-out call may still reach a busy engine), and
 * while the engine would still list it.
 */
function settleNeverTaken(entry: PendingPost, tickets: WriteTicket[], now = Date.now()): void {
  const age = now - (entry.submittedAt ?? entry.createdAt);
  if (age <= ORPHAN_WINDOW_MS || age >= LISTED_CONFIRMED_MS || !neverTaken(entry, tickets)) return;
  markLost(entry);
}

/**
 * An orphan proved never sent: the target's reply or quote count it moved
 * goes back (a Retry moves it again), and its text returns to the draft.
 */
function markLost(entry: PendingPost): void {
  abandonCutShort(publishKey(entry.localId));
  patchEntry(entry.localId, { lost: true });
  settleFailure({ ...entry, lost: true });
}

/**
 * The reconciler's automatic checks of a post ran out with its outcome still
 * unknown: the card reads "Couldn't confirm · Edit", and a toast says so
 * once. Never while its call still runs (its answer will settle it): a post
 * edited and posted again then would land twice. A resumed thread has no
 * card to edit from: its text goes back to the draft instead.
 */
function markUnprovable(localId: string): void {
  const entry = getEntry(localId);
  if (!entry || entry.unprovable || stillSending(entry) || phaseOf(entry) !== 'unsettled') return;
  patchEntry(localId, { unprovable: true });
  if (entry.placement === 'none') settleFailure({ ...entry, unprovable: true });
  else toast(POST_UNCONFIRMED_TEXT);
}

/** The reconciler's job for a post whose call never named its ticket. */
const orphanJob = (localId: string) => `post.orphan:${localId}`;

/**
 * One check of an orphan, run by the reconciler: it looks for the ticket its
 * call made (`writes.list`), and when the engine never took the call, nothing
 * went out ("Couldn't post · Retry · Edit"). Resolves true once that is known.
 */
async function checkOrphan(localId: string): Promise<boolean> {
  const unsettled = (e: PendingPost | undefined) => e?.orphaned === true && !e.ticketId && !e.confirmedAt && !e.lost;
  if (!unsettled(getEntry(localId))) return true;
  const tickets = await adoptOrphans();
  const after = getEntry(localId);
  if (!after || !unsettled(after)) return true;
  settleNeverTaken(after, tickets);
  return !unsettled(getEntry(localId));
}

/** Hands an orphan to the reconciler (5 s, 15 s, 60 s, then on foreground). */
function followOrphan(localId: string): void {
  reconcile(orphanJob(localId), { run: () => checkOrphan(localId) });
}

/** Follows each orphan whose ticket the engine now lists (`writes.list`); returns the list. */
async function adoptOrphans(): Promise<WriteTicket[]> {
  const orphans = () => Object.values(usePendingPosts.getState().entries).filter((e) => e.orphaned && !e.ticketId);
  if (orphans().length === 0) return [];
  const tickets = await engine.api.writes.list();
  for (const ticket of [...tickets].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())) {
    // Through the tracker too: an adopted ticket that is still unconfirmed is checked from here.
    receiveTicket(noteTicket(ticket));
  }
  return tickets;
}

/** Refused because posting isn't open: a resend pays for the same refusal. */
const closedRefusal = (ticket: WriteTicket | null | undefined) => ticket?.error?.code === 'MODERATION_NOT_SEATED';

/**
 * "Retry" / "Retry the rest". A ticket the engine proved did not land is
 * retried in place (it resumes past the parts that landed); a refused one
 * is published again with the posted parts as `resume`. Never while the
 * write may still land.
 */
export function retryPending(localId: string): void {
  const entry = getEntry(localId);
  if (!entry) return;
  const ticket = entry.ticket;
  const status = pendingStatus(entry);
  if (!status || (status.state !== 'failed' && status.state !== 'partial')) return;
  // Refused because posting isn't open: sending again pays for the same refusal. Edit posts it once it opens.
  if (closedRefusal(ticket)) return;
  deleteDraft(entry.identityId, entry.context, localId);
  if (ticket?.retryable) {
    submit(localId, true).catch(() => undefined);
    return;
  }
  const posted = postedIds(entry);
  patchEntry(localId, {
    draft: {
      ...entry.draft,
      resume: posted.some(Boolean) ? { postedIds: posted } : null,
      // The image went with the first part: a resume past it must not put it on the next one.
      mediaUrl: posted[0] ? null : (entry.draft.mediaUrl ?? null),
    },
    ticketId: null,
    ticket: null,
    refused: false,
    orphaned: false,
    lost: false,
    unprovable: false,
  });
  if (ticket) engine.api.writes.dismiss(ticket.id).catch(() => undefined);
  submit(localId, false).catch(() => undefined);
}

/**
 * "Edit": compose opens on the post's text. With its context free, the
 * text goes back to that draft and the card goes; when another draft holds
 * the context, compose opens on a slot of its own and the card stays until
 * that is posted or deleted.
 */
export function editPending(localId: string): void {
  const entry = getEntry(localId);
  if (!entry) return;
  const { mode, targetId } = entry.context;
  const params = mode === 'reply' ? { replyTo: targetId ?? '' } : mode === 'quote' ? { quote: targetId ?? '' } : {};
  const ownSlot = loadDraft(entry.identityId, { ...entry.context, pendingId: localId }) !== null;
  if (!ownSlot && returnToDraft(entry)) {
    discardPending(localId);
    router.push({ pathname: '/compose', params });
  } else {
    router.push({ pathname: '/compose', params: { ...params, pending: localId } });
  }
}

/** Forgets a pending post and its card (compose posts its returned draft anew, or Edit). */
export function discardPending(localId: string): void {
  const entry = getEntry(localId);
  stopReconciling(orphanJob(localId));
  dropEntry(localId);
  replaceInCaches(localId, null);
  if (entry?.ticketId) engine.api.writes.dismiss(entry.ticketId).catch(() => undefined);
}

/** UX_SPEC §5.4: "Posted", "Reply posted", "Quote posted"; a thread of several parts, "Thread posted". */
const SUCCESS = {
  post: 'Posted',
  quote: 'Quote posted',
  reply: 'Reply posted',
} as const;

/**
 * The post landed: the card becomes the real post (seeded by
 * `content.created` when it arrived) and stays pinned for a while. `ticket`
 * is the ticket that confirmed it; null for a cut-short call whose post a
 * list showed, which settles quietly (the user asked for nothing). On dev a
 * quote takes the viewer's one slot on the quoted post (PRD ENG-02).
 */
function confirmed(entry: PendingPost, ticket: WriteTicket | null): void {
  const realId = firstPostedId(ticket ? { ...entry, ticket } : entry);
  const real = realId ? (queryClient.getQueryData<PostDTO>(queryKeys.post.detail(realId)) ?? null) : null;
  const post = realId ? { ...entry.post, id: realId, ...(real ?? {}) } : null;
  stopReconciling(orphanJob(entry.localId));
  if (post) patchEntry(entry.localId, { ...(ticket ? { ticket } : {}), post, confirmedAt: Date.now(), orphaned: false });
  else dropEntry(entry.localId);
  replaceInCaches(entry.localId, post);
  const quoted = entry.draft.quote;
  if (quoted && realId && getCapabilities()?.repostsAreQuotes) holdOwnQuote(quoted.id, realId);
  deleteDraft(entry.identityId, entry.context, entry.localId);
  deleteDraft(entry.identityId, { ...entry.context, pendingId: entry.localId });
  if (!ticket) return;
  const total = entry.draft.parts.length;
  toast.success(total > 1 ? 'Thread posted' : SUCCESS[entry.context.mode]);
}

/**
 * The orphan a ticket the app has not followed belongs to: only when exactly
 * one could have made it (two posts cut short together cannot be told apart,
 * so neither is guessed: each settles when a list shows it, or offers Edit
 * once the reconciler's checks run out). None while a submit still waits
 * for its own.
 */
function orphanFor(ticket: WriteTicket, entries: PendingPost[]): PendingPost | undefined {
  if (submitting > 0) return undefined;
  const candidates = entries.filter((e) => e.orphaned && !e.ticketId && ticketMatches(e, ticket));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** A ticket update for a pending post: track it, finish it, or bring its text back to the draft. */
function receiveTicket(ticket: WriteTicket): void {
  const entries = Object.values(usePendingPosts.getState().entries);
  if (entries.some((e) => e.ticketId === ticket.id) === false) {
    // Not ours yet: a cut-short call's ticket, restored by the engine.
    const orphan = orphanFor(ticket, entries);
    if (!orphan) return;
    // Its ticket's own checks take over from the search for it.
    stopReconciling(orphanJob(orphan.localId));
    patchEntry(orphan.localId, { ticketId: ticket.id, orphaned: false, lost: false, unprovable: false });
  }
  const entry = Object.values(usePendingPosts.getState().entries).find((e) => e.ticketId === ticket.id);
  if (!entry || entry.confirmedAt) return;
  const before = phaseOf(entry);
  const next = { ...entry, ticket };
  if (ticket.state === 'confirmed') {
    confirmed(entry, ticket);
    return;
  }
  patchEntry(entry.localId, { ticket });
  const after = phaseOf(next);
  // Unconfirmed while its call ran, then still unconfirmed once it answered: that answer counts.
  const answered = stillSending(entry) && !stillSending(next);
  if (before === after && !answered) return;
  if (after === 'failed') settleFailure(next);
  // A resumed thread has no card to wait on: with a part whose id is not known, its text returns
  // to the draft (the parts known to have posted marked as posted). Not while its call still
  // runs: those parts may still land, and posted again from the draft they would land twice.
  else if (after === 'unsettled' && next.placement === 'none' && !stillSending(next) && postedIds(next).some((id) => !id)) {
    settleFailure(next);
  }
  // A failure the engine cannot check (it may have landed): "Couldn't confirm · Edit" at once.
  else if (mayHaveLanded(ticket)) markUnprovable(entry.localId);
}

/** Whether `post` is what an entry's card shows: same author, kind, parent, quote and text. */
const isCardOf = (e: PendingPost, post: PostDTO) =>
  e.identityId === post.author.id &&
  e.post.kind === post.kind &&
  (e.post.parentId ?? null) === (post.parentId ?? null) &&
  (e.post.quotedPostId ?? null) === (post.quotedPostId ?? null) &&
  e.post.content === post.content.trim();

/** The card becomes the real post it was found to be: a list never shows both. */
function adopt(entry: PendingPost, post: PostDTO): void {
  patchEntry(entry.localId, { adoptedId: post.id });
  replaceInCaches(entry.localId, { ...entry.post, ...post });
}

/**
 * `content.created` for a post this device is still publishing (a thread's
 * first part, before the ticket names it): the card becomes that post, so a
 * feed refetch never shows it twice.
 */
function adoptCreated({ post }: ContentCreatedEvent): void {
  const entry = Object.values(usePendingPosts.getState().entries).find(
    (e) => !e.confirmedAt && !e.adoptedId && e.placement !== 'none' && isCardOf(e, post),
  );
  if (entry) adopt(entry, post);
}

/**
 * How far before its submit a listed post may be dated and still be the
 * card's (a device clock ahead of the chain's). Short, so the same words
 * posted from elsewhere just before are not taken for it.
 */
const SEEN_SKEW_MS = 60_000;
/** A refresh asks the engine about one post at most this often. */
const SEEN_CHECK_MS = 30_000;
const seenChecks = new Map<string, number>();

/** Every post in a cached list's data (pages, a thread's focus and replies, quoted posts). */
function postsIn(value: unknown, into: PostDTO[] = []): PostDTO[] {
  if (Array.isArray(value)) {
    for (const item of value) postsIn(item, into);
  } else if (isObject(value) && !(value instanceof Date)) {
    if (typeof value.id === 'string' && typeof value.content === 'string' && isObject(value.author)) {
      into.push(value as unknown as PostDTO);
    }
    for (const child of Object.values(value)) if (typeof child === 'object') postsIn(child, into);
  }
  return into;
}

/**
 * A refreshed list that shows a post whose outcome is unknown on chain (PRD
 * COMP-10: it "becomes normal without user action on the next refresh").
 * A card whose post is there by its text becomes that post, so the list
 * never shows both. With a ticket, the reconciler checks it now, which the
 * engine proves by id or by text; a cut-short call with none (its ticket
 * never made, or no longer listed) is settled by the sighting itself, when
 * it is a single post. Nothing is ever sent.
 */
function settleSeen(data: unknown, now = Date.now()): void {
  const viewerId = useSessionStore.getState().session?.identityId;
  const entries = Object.values(usePendingPosts.getState().entries);
  const waiting = entries.filter(
    (e) => e.identityId === viewerId && e.placement !== 'none' && phaseOf(e) === 'unsettled',
  );
  if (waiting.length === 0) return;
  const posts = postsIn(data);
  // Neither a card itself nor a post another entry already is.
  const claimed = new Set(entries.flatMap((e) => [e.localId, firstPostedId(e)]));
  for (const entry of waiting) {
    const realId = firstPostedId(entry);
    const since = (entry.submittedAt ?? entry.createdAt) - SEEN_SKEW_MS;
    const seen = realId
      ? posts.find((post) => post.id === realId)
      : posts.find((post) => !claimed.has(post.id) && isCardOf(entry, post) && new Date(post.createdAt).getTime() >= since);
    if (!seen) continue;
    if (!realId) {
      claimed.add(seen.id);
      adopt(entry, seen);
    }
    if (!entry.ticketId) {
      // A thread's later parts are not in the sighting: it waits, and Edit resumes past its first.
      const adopted = getEntry(entry.localId);
      if (adopted && entry.draft.parts.length === 1) confirmed(adopted, null);
      continue;
    }
    // Only an unconfirmed ticket can be checked (also once its automatic checks ran out).
    if (entry.ticket?.state !== 'unconfirmed') continue;
    if (now - (seenChecks.get(entry.localId) ?? 0) < SEEN_CHECK_MS) continue;
    seenChecks.set(entry.localId, now);
    // Quietly: the user asked for nothing. The outcome arrives as `write.status`, ahead of the reply.
    recheckWrite(entry.ticketId).catch((error: unknown) =>
      appendLog('warn', 'host', `Checking a listed post failed: ${errorMessage(error)}`),
    );
  }
}

/**
 * Asks the engine for every pending ticket of the account (after a restart);
 * a ticket it no longer has goes. Posts whose call never named its ticket go
 * back to the reconciler.
 */
function resumeAccount(identityId: string): void {
  for (const entry of Object.values(usePendingPosts.getState().entries)) {
    if (entry.identityId !== identityId || entry.confirmedAt) continue;
    if (!entry.ticketId) {
      if (entry.orphaned && !entry.lost) followOrphan(entry.localId);
      continue;
    }
    engine.api.writes
      .get(entry.ticketId)
      .then((ticket) => {
        // Through the tracker too: one unconfirmed since before a relaunch is checked from here.
        if (ticket) receiveTicket(noteTicket(ticket));
        else if (phaseOf(entry) !== 'failed') {
          // Pruned by the engine: it confirmed long ago. The next refresh shows the real post.
          dropEntry(entry.localId);
          replaceInCaches(entry.localId, null);
        }
      })
      .catch((error: unknown) => appendLog('warn', 'host', `Reading a pending post failed: ${errorMessage(error)}`));
  }
  // Calls a restart cut short: their tickets, if the engine made them.
  adoptOrphans()
    .then((tickets) => {
      // A resumed thread has no card to wait on: with no ticket, its text returns to the draft.
      for (const entry of Object.values(usePendingPosts.getState().entries)) {
        if (entry.identityId !== identityId || !entry.orphaned || entry.ticketId || entry.placement !== 'none') continue;
        if (!neverTaken(entry, tickets)) continue;
        stopReconciling(orphanJob(entry.localId));
        markLost(entry);
      }
    })
    .catch((error: unknown) => appendLog('warn', 'host', `Reading restored posts failed: ${errorMessage(error)}`));
}

/** The reconciler's job that follows an entry's outcome, if any. */
function jobOfEntry(entry: PendingPost): string | null {
  if (entry.ticketId) return ticketJob(entry.ticketId);
  return entry.orphaned ? orphanJob(entry.localId) : null;
}

/**
 * Signing out deletes the account's drafts (posts and blog posts), its unsent messages, the posts it had on their
 * way and the delivered files it saved (PRD AUTH-11).
 */
function forgetAccount(identityId: string): void {
  forgetDrafts(identityId);
  forgetBlogDrafts(identityId);
  forgetDmDrafts(identityId);
  forgetDeliveredFiles(identityId);
  for (const entry of Object.values(usePendingPosts.getState().entries)) {
    if (entry.identityId === identityId) dropEntry(entry.localId);
  }
}

/** After a sign-out: every account seen here that is no longer on the device loses its compose data. */
function forgetSignedOut(seen: Set<string>): void {
  engine.api.session
    .accounts()
    .then((accounts) => {
      const kept = new Set(accounts.map((a) => a.identityId));
      const owners = Object.values(usePendingPosts.getState().entries).map((e) => e.identityId);
      for (const id of new Set([...seen, ...owners])) {
        if (!kept.has(id)) {
          forgetAccount(id);
          seen.delete(id);
        }
      }
    })
    .catch((error: unknown) => appendLog('warn', 'host', `Clearing signed-out drafts failed: ${errorMessage(error)}`));
}

/**
 * Starts following pending posts: their tickets, the lists that should show
 * them, and the account. The root layout starts it once; returns the stop.
 */
export function startPendingPosts(): () => void {
  const stopTickets = onEngineEvent('write.status', receiveTicket);
  const stopCreated = onEngineEvent('content.created', adoptCreated);
  const stopCache = queryClient.getQueryCache().subscribe((event) => {
    const loaded =
      (event.type === 'updated' && event.action.type === 'success') ||
      (event.type === 'added' && event.query.state.data !== undefined);
    if (!loaded || !listKind(event.query.queryKey)) return;
    settleSeen(event.query.state.data);
    placeCards([event.query]);
  });
  // Once per engine boot and account.
  let reconciled = '';
  const onSession = () => {
    const { status, session } = useSessionStore.getState();
    const key = `${engineSupervisor.getStatus().epoch}:${session?.identityId ?? ''}`;
    if (status !== 'signed-in' || !session || key === reconciled) return;
    reconciled = key;
    resumeAccount(session.identityId);
    placeCards();
  };
  const stopSession = useSessionStore.subscribe(onSession);
  onSession();
  // The accounts signed in here, for sign-out to clear.
  const seen = new Set<string>();
  const stopSeen = useSessionStore.subscribe(({ session }) => {
    if (session) seen.add(session.identityId);
  });
  const signedIn = useSessionStore.getState().session?.identityId;
  if (signedIn) seen.add(signedIn);
  const stopSignOut = onEngineEvent('session.changed', ({ reason }) => {
    if (reason === 'signed-out') forgetSignedOut(seen);
  });
  // Signing out another account changes no session, so the engine announces nothing: the account
  // leaving the device's list is the cue (AUTH-11).
  const stopAccounts = useSessionStore.subscribe((state, previous) => {
    if (state.accounts === previous.accounts) return;
    const kept = new Set(state.accounts.map((account) => account.identityId));
    for (const { identityId } of previous.accounts) {
      if (kept.has(identityId)) continue;
      forgetAccount(identityId);
      seen.delete(identityId);
    }
  });
  // A post deleted while pinned must not come back with the pin.
  const stopRemoved = useRemovedPosts.subscribe(({ ids }) => {
    for (const entry of Object.values(usePendingPosts.getState().entries)) {
      if (entry.confirmedAt && ids.has(entry.post.id)) dropEntry(entry.localId);
    }
  });
  // A post whose automatic checks ran out: "Couldn't confirm · Edit", said once.
  const stopExhausted = useReconcileStore.subscribe(({ exhausted }, previous) => {
    if (exhausted === previous.exhausted) return;
    for (const entry of Object.values(usePendingPosts.getState().entries)) {
      const job = jobOfEntry(entry);
      if (job && exhausted[job] && !previous.exhausted[job]) markUnprovable(entry.localId);
    }
  });
  return () => {
    stopExhausted();
    stopTickets();
    stopCreated();
    stopCache();
    stopSession();
    stopSeen();
    stopSignOut();
    stopAccounts();
    stopRemoved();
  };
}

/**
 * The write-status row for a post, when it is a pending card of the
 * signed-in account (PostItem renders it as the optimistic variant).
 */
export function usePendingWriteStatus(postId: string): WriteStatusProps | null {
  // The card, or the real post it became (adopted, or the root a resumed thread already posted).
  const entry = usePendingPosts(
    (s) => s.entries[postId] ?? Object.values(s.entries).find((e) => firstPostedId(e) === postId),
  );
  const viewerId = useSessionStore((s) => s.session?.identityId ?? null);
  if (!entry || entry.identityId !== viewerId) return null;
  const status = pendingStatus(entry);
  if (!status) return null;
  const { localId } = entry;
  return {
    status,
    onRetry: closedRefusal(entry.ticket) ? undefined : () => retryPending(localId),
    onRetryRest: () => retryPending(localId),
    onEdit: () => editPending(localId),
  };
}

/** The signed-in author for an optimistic card: their profile (given or cached), else the session's name. */
export function viewerAuthor(identityId: string, username: string | null, known?: ProfileDTO | null): AuthorDTO {
  const profile = known ?? queryClient.getQueryData<ProfileDTO | null>(queryKeys.profile.detail(identityId));
  if (profile) {
    return { id: identityId, username: profile.username, displayName: profile.displayName, avatar: profile.avatar, resolved: true };
  }
  const style = engineSupervisor.getStatus().info?.avatarStyles?.defaultStyle ?? 'thumbs';
  return {
    id: identityId,
    username,
    displayName: username ?? `User ${identityId.slice(-6)}`,
    avatar: { uri: null, dicebear: { style, seed: identityId } },
    resolved: true,
  };
}
