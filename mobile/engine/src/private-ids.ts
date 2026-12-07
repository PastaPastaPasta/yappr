/**
 * Ids a host read named from a private post's decrypted text (`posts.get`
 * with `private`). Forwarded console lines show them as `[private]` for the
 * rest of the session, so lib's own logging of those reads, or of the
 * documents it caches from them, never reaches the diagnostics log.
 */
const privateIds = new Set<string>()

export function hidePrivateIds(ids: readonly (string | undefined)[]): void {
  for (const id of ids) if (id) privateIds.add(id)
}

export function withoutPrivateIds(text: string): string {
  let shown = text
  for (const id of privateIds) if (shown.includes(id)) shown = shown.split(id).join('[private]')
  return shown
}
