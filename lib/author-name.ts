/** Whether a display name is a real profile name rather than one of our placeholders. */
export function hasRealProfile(displayName: string | null | undefined, identityId: string): boolean {
  if (!displayName || displayName === 'Unknown User') return false
  return displayName !== `User ${identityId.slice(-6)}` && displayName !== `User ${identityId.slice(-8)}`
}

interface NamedAuthor {
  id: string
  username?: string | null
  displayName?: string | null
}

/**
 * The name shown for an author. A profile is optional: without one the DPNS
 * label is the name, and without either the same "User abc123" the profile
 * page shows.
 */
export function authorName({ id, username, displayName }: NamedAuthor): string {
  if (displayName && hasRealProfile(displayName, id)) return displayName
  const label = username && !username.startsWith('user_') ? username.replace(/\.dash$/i, '') : ''
  return label || `User ${id.slice(-6)}`
}
