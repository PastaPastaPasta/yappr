/**
 * Ids a host read named from a private post's decrypted text (`posts.get`
 * with `private`). Forwarded console lines show them as `[private]` for the
 * rest of the session, so lib's own logging of those reads, or of the
 * documents it caches from them, never reaches the diagnostics log.
 */
const privateIds = new Set<string>()

/** Base58 runs: an identity or document id is one of 43 or 44 characters. */
const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]+/g

export function hidePrivateIds(ids: readonly (string | null | undefined)[]): void {
  for (const id of ids) if (id) privateIds.add(id)
}

export function withoutPrivateIds(text: string): string {
  if (privateIds.size === 0) return text
  return text.replace(BASE58_RUN, run => ((run.length === 43 || run.length === 44) && privateIds.has(run) ? '[private]' : run))
}

/** Tests only: each starts with nothing hidden. */
export function clearPrivateIds(): void {
  privateIds.clear()
}
