/** Whether a display name is a real profile name rather than one of our placeholders. */
export function hasRealProfile(displayName: string | null | undefined, identityId: string): boolean {
  const trimmed = displayName?.trim()
  if (!trimmed || trimmed === 'Unknown User') return false
  return (
    trimmed !== `User ${identityId.slice(-6)}` &&
    trimmed !== `User ${identityId.slice(-8)}` &&
    trimmed !== `${identityId.slice(0, 8)}...` &&
    trimmed !== `${identityId.slice(0, 8)}…`
  )
}

/** The root label of a DPNS username (`pasta.dash` -> `pasta`), or empty for placeholders. */
export function dpnsRoot(username: string | null | undefined, identityId?: string): string {
  const trimmed = username?.trim()
  if (!trimmed || trimmed.startsWith('user_')) return ''
  if (identityId && (trimmed === `${identityId.slice(0, 8)}...` || trimmed === `${identityId.slice(0, 8)}…`)) return ''
  return trimmed.replace(/\.dash$/i, '')
}

interface NamedAuthor {
  id: string
  username?: string | null
  displayName?: string | null
}

/**
 * The name shown for an author. A profile is optional: without one (or without
 * a display name set on it) the DPNS root label is the name, and without
 * either the same "User abc123" the profile page shows.
 */
export function authorName({ id, username, displayName }: NamedAuthor): string {
  if (displayName && hasRealProfile(displayName, id)) return displayName.trim()
  const label = dpnsRoot(username, id)
  return label || `User ${id.slice(-6)}`
}
