/**
 * Naming a file or directory in the guest.
 *
 * The guest kernel is the only real authority here, so this checks the four things
 * that are certainly wrong rather than pretending to know the filesystem's rules: an
 * empty name, a slash (which would silently create somewhere else), the two reserved
 * dot entries, and a null byte (which truncates the path in every C API downstream).
 * Everything else is the guest's call and comes back as a real error.
 *
 * A name equal to the one it started as is always valid: reopening a rename dialog
 * and pressing Enter should not be an error, and the collision check would otherwise
 * flag the entry against itself.
 */
export function validateName(
  name: string,
  request: { initial?: string; siblings: readonly string[] },
): string | undefined {
  const trimmed = name.trim()
  if (trimmed.length === 0) return 'A name is required.'
  if (trimmed === request.initial) return undefined
  if (trimmed.includes('/')) {
    return 'A name cannot contain a slash. Create the parent directory first.'
  }
  if (trimmed === '.' || trimmed === '..') return 'That name is reserved by the filesystem.'
  if (trimmed.includes('\0')) return 'A name cannot contain a null byte.'
  if (request.siblings.includes(trimmed)) return 'Something with that name is already here.'
  return undefined
}
