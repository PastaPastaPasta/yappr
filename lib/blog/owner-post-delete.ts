/**
 * The author's post list after an accepted delete: the reloaded list, or, when
 * the reload fails, the list on screen updated as the reload would have.
 * Never throws: the delete already went through. The update applies only to
 * a list that still holds the post, so another blog's list opened meanwhile
 * is left alone.
 *
 * `listsDeleted`: whether the list shows deleted posts (blog v7/v8). From v9
 * the listing reads only live posts, so the deleted one leaves the list.
 */
export async function ownerPostsAfterDelete<P extends { id: string; deleted?: boolean; labels?: readonly string[] }>(
  postId: string,
  reload: () => Promise<P[]>,
  listsDeleted: boolean,
): Promise<(current: P[]) => P[]> {
  const update = await reload().then(
    (posts) => () => posts,
    () =>
      listsDeleted
        ? (current: P[]) => current.map((post) => (post.id === postId ? { ...post, deleted: true, labels: [] } : post))
        : (current: P[]) => current.filter((post) => post.id !== postId),
  )
  return (current) => (current.some((post) => post.id === postId) ? update(current) : current)
}
