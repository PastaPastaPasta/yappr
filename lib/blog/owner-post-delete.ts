/**
 * The author's delete, then a reload of their post list. The delete is what
 * counts: once it is accepted, a failed reload updates the list already on
 * screen as the reload would have, instead of reporting the delete as failed.
 * Throws only when the delete itself fails or is refused.
 *
 * `listsDeleted`: whether the list shows deleted posts (blog v7/v8). From v9
 * the listing reads only live posts, so the deleted one leaves the list.
 */
export async function deleteOwnerPostAndReload<P extends { id: string; deleted?: boolean; labels?: readonly string[] }>(
  postId: string,
  deletePost: () => Promise<boolean>,
  reload: () => Promise<P[]>,
  listsDeleted: boolean,
): Promise<(current: P[]) => P[]> {
  if (!(await deletePost())) throw new Error('The delete was not accepted')
  try {
    const posts = await reload()
    return () => posts
  } catch {
    if (!listsDeleted) return (current) => current.filter((post) => post.id !== postId)
    return (current) => current.map((post) => (post.id === postId ? { ...post, deleted: true, labels: [] } : post))
  }
}
