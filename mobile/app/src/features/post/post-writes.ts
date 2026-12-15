import type { PostDTO, TargetRef, WriteTicket } from '@engine/api';

import { queryKeys } from '~/data/keys';
import {
  applyFollowing,
  applyViewerState,
  dropFromLists,
  dropReplyFromCount,
  hidePost,
  markPostDeleted,
  setFollowing,
  setViewerState,
  showPost,
} from '~/data/optimistic';
import { useSessionStore } from '~/data/session';
import { errorCode, type WriteSpec } from '~/data/writes';
import { queryClient } from '~/state/query-client';

/**
 * The engagement writes a post's controls make (PRD ENG-01 – ENG-08), as
 * `WriteSpec`s for `submitWrite` / `useWrite`. Each one patches every cached
 * copy of the post at once and is undone if the write fails. An unconfirmed
 * write counts as done (PRD G-3): the reconciler checks it quietly. Screens
 * that show posts (thread, bookmarks, profile) reuse these.
 */

/**
 * A restored ticket for this write (after an engine restart cut the call
 * short): the op this write asked for (`on` or `off`), on this post.
 */
const ticketOnPost =
  <V extends { post: PostDTO }>(on: string, off: string, isOn: (vars: V) => boolean) =>
  (ticket: WriteTicket, vars: V): boolean =>
    ticket.op === (isOn(vars) ? on : off) && (ticket.target as { id?: string } | null)?.id === vars.post.id;

/** The engine's reference to a post or reply. */
export function targetOf(post: PostDTO): TargetRef {
  return { id: post.id, kind: post.kind, ownerId: post.author.id, rootPostId: post.rootPostId ?? null };
}

export const likeWrite: WriteSpec<{ post: PostDTO; like: boolean }> = {
  key: ({ post }) => `like:${post.id}`,
  submit: (api, { post, like }) => (like ? api.engage.like(targetOf(post)) : api.engage.unlike(targetOf(post))),
  // Its change is the query cache's alone, which the chain read repairs (`WriteSpec.reconcile`).
  reconcile: null,
  optimistic: ({ post, like }) => setViewerState(post.id, { liked: like }),
  reapply: ({ post, like }, queries) => applyViewerState(post.id, { liked: like }, queries),
  intent: ({ like }) => like,
  matches: ticketOnPost('like', 'unlike', ({ like }: { post: PostDTO; like: boolean }) => like),
  failureMessage: ({ like }) => (like ? "Couldn't like this post. Try again." : "Couldn't unlike this post. Try again."),
};

export interface RepostVars {
  post: PostDTO;
  repost: boolean;
  /** v10: the viewer's slot holds a quote with text, which only a delete undoes (confirm first). */
  onQuoteHasText?: () => void;
}

const repostPatch = (repost: boolean) =>
  repost ? { reposted: true } : { reposted: false, ownQuoteId: null, ownQuoteBare: false };

export const repostWrite: WriteSpec<RepostVars> = {
  key: ({ post }) => `repost:${post.id}`,
  submit: (api, { post, repost }) => (repost ? api.engage.repost(targetOf(post)) : api.engage.unrepost(targetOf(post))),
  // Undoing a v10 repost deletes the bare quote, which frees the slot.
  // Its change is the query cache's alone, which the chain read repairs (`WriteSpec.reconcile`).
  reconcile: null,
  optimistic: ({ post, repost }) => setViewerState(post.id, repostPatch(repost)),
  reapply: ({ post, repost }, queries) => applyViewerState(post.id, repostPatch(repost), queries),
  intent: ({ repost }) => repost,
  matches: ticketOnPost('repost', 'unrepost', ({ repost }: RepostVars) => repost),
  failureMessage: ({ repost }) => (repost ? "Couldn't repost this post. Try again." : "Couldn't undo your repost. Try again."),
  onRejected: (error, { onQuoteHasText }) => {
    if (errorCode(error) !== 'QUOTE_HAS_TEXT' || !onQuoteHasText) return false;
    onQuoteHasText();
    return true;
  },
};

export const bookmarkWrite: WriteSpec<{ post: PostDTO; bookmark: boolean }> = {
  key: ({ post }) => `bookmark:${post.id}`,
  submit: (api, { post, bookmark }) =>
    bookmark ? api.engage.bookmark(targetOf(post)) : api.engage.unbookmark(targetOf(post)),
  // Its change is the query cache's alone, which the chain read repairs (`WriteSpec.reconcile`).
  reconcile: null,
  optimistic: ({ post, bookmark }) => setViewerState(post.id, { bookmarked: bookmark }),
  reapply: ({ post, bookmark }, queries) => applyViewerState(post.id, { bookmarked: bookmark }, queries),
  intent: ({ bookmark }) => bookmark,
  matches: ticketOnPost('bookmark', 'unbookmark', ({ bookmark }: { post: PostDTO; bookmark: boolean }) => bookmark),
  failureMessage: ({ bookmark }) =>
    bookmark ? "Couldn't bookmark this post. Try again." : "Couldn't remove your bookmark. Try again.",
};

/** Every cached copy of the viewer's profile, by id or by name (not its post tabs), and their Following list. */
function refetchOwnFollowing(viewer: string): void {
  const detail = queryKeys.profile.detail(viewer);
  queryClient
    .invalidateQueries({
      predicate: ({ queryKey, state }) =>
        queryKey.length === detail.length &&
        queryKey.slice(0, -1).every((part, i) => part === detail[i]) &&
        (queryKey.at(-1) === viewer || (state.data as { id?: unknown } | null | undefined)?.id === viewer),
    })
    .catch(() => undefined);
  queryClient.invalidateQueries({ queryKey: queryKeys.profile.following(viewer), exact: true }).catch(() => undefined);
}

export const followWrite: WriteSpec<{ authorId: string; follow: boolean }> = {
  key: ({ authorId }) => `follow:${authorId}`,
  submit: (api, { authorId, follow }) => (follow ? api.graph.follow(authorId) : api.graph.unfollow(authorId)),
  // Its change is the query cache's alone, which the chain read repairs (`WriteSpec.reconcile`).
  reconcile: null,
  optimistic: ({ authorId, follow }) => setFollowing(authorId, follow),
  // A profile reopened while the write is on its way reads the chain before it lands.
  reapply: ({ authorId, follow }, queries) => {
    applyFollowing(authorId, follow, queries);
  },
  // The viewer's own profile (under their id or a name) and Following list, read again now the chain has it.
  onConfirmed: (ticket) => {
    const viewer = ticket.identityId ?? useSessionStore.getState().session?.identityId;
    if (viewer) refetchOwnFollowing(viewer);
  },
  intent: ({ follow }) => follow,
  matches: (ticket, { authorId, follow }) =>
    ticket.op === (follow ? 'follow' : 'unfollow') &&
    (ticket.target as { identityId?: string } | null)?.identityId === authorId,
  failureMessage: ({ follow }) => (follow ? "Couldn't follow this account. Try again." : "Couldn't unfollow this account. Try again."),
};

/**
 * Delete own post or reply (ENG-06). It leaves every list at once and comes
 * back if the delete fails; confirmed, it leaves the cached lists too (so a
 * relaunch keeps it out), and every other cached copy reads as deleted.
 * `quotedPostId` is set for the viewer's v10 quote (from the repost menu's
 * "Delete your quote", or its own menu): the post whose one slot it holds.
 */
export const deleteWrite: WriteSpec<{ target: TargetRef; quotedPostId?: string; parentId?: string }> = {
  key: ({ target }) => `delete:${target.id}`,
  submit: (api, { target }) => api.posts.delete(target),
  // Hidden in the removed-posts store, outside the query cache: shown again, and the chain read says if it is gone.
  reconcile: ({ target }) => showPost(target.id),
  optimistic: ({ target, quotedPostId, parentId }) => {
    const unhide = hidePost(target.id);
    const uncount = parentId ? dropReplyFromCount(parentId) : undefined;
    // Deleting the viewer's quote frees their slot on the quoted post, and takes it out of its count.
    const unslot = quotedPostId
      ? setViewerState(quotedPostId, { reposted: false, ownQuoteId: null, ownQuoteBare: false })
      : undefined;
    return () => {
      unhide();
      uncount?.();
      unslot?.();
    };
  },
  // A second delete while the first is pending asks for the same thing: dropped, never sent.
  intent: () => 'deleted',
  onConfirmed: (_ticket, { target, parentId }) => {
    markPostDeleted(target.id);
    dropFromLists(target.id);
    // A nested reply also leaves its thread's root count, which only a read of the root brings down.
    if (parentId && target.rootPostId && target.rootPostId !== parentId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.post.detail(target.rootPostId) }).catch(() => undefined);
    }
  },
  matches: (ticket, { target }) => ticket.op === 'post.delete' && (ticket.target as { id?: string } | null)?.id === target.id,
  failureMessage: ({ target }) => `Couldn't delete ${target.kind === 'reply' ? 'reply' : 'post'}. Try again.`,
};
