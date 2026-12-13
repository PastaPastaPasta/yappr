/**
 * The author's delete, then a reload of their post list. The delete is what
 * counts: once it is accepted, a failed reload marks the post deleted in the
 * list already on screen instead of reporting the delete as failed.
 * Throws only when the delete itself fails or is refused.
 */
export async function deleteOwnerPostAndReload<P extends { id: string; deleted?: boolean }>(
  postId: string,
  deletePost: () => Promise<boolean>,
  reload: () => Promise<P[]>,
): Promise<(current: P[]) => P[]> {
  if (!(await deletePost())) throw new Error('The delete was not accepted')
  try {
    const posts = await reload()
    return () => posts
  } catch {
    return (current) => current.map((post) => (post.id === postId ? { ...post, deleted: true } : post))
  }
}
