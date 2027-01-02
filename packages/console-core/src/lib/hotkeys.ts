/**
 * Keyboard shortcuts: the matching rules, and the list the help sheet reads.
 *
 * Pure on purpose — no React, no `document` — because the interesting part is not
 * attaching a listener, it is deciding whether a keystroke was meant for the console
 * or for whatever the operator is typing into. Getting that wrong in *this* product is
 * not cosmetic: a terminal is a first-class surface here, and a global handler that
 * swallows `Ctrl+C` inside it would kill a shortcut the guest process needs.
 *
 * `mod` is Cmd on Apple platforms and Ctrl elsewhere, resolved from the event rather
 * than from a platform sniff, so a Mac user on an external PC keyboard gets both.
 */

export interface KeyLikeEvent {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}

export interface Hotkey {
  key: string
  mod: boolean
  shift: boolean
  alt: boolean
}

/**
 * `'mod+k'`, `'shift+?'`, `'/'`. Case-insensitive; the key is lowercased so a
 * descriptor never has to guess whether Shift was involved in producing it.
 */
export function parseHotkey(descriptor: string): Hotkey {
  const parts = descriptor
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  const key = parts[parts.length - 1] ?? ''
  return {
    key,
    mod: parts.includes('mod'),
    shift: parts.includes('shift'),
    alt: parts.includes('alt'),
  }
}

export function matchesHotkey(descriptor: string, event: KeyLikeEvent): boolean {
  const hotkey = parseHotkey(descriptor)
  if (event.key.toLowerCase() !== hotkey.key) return false
  const mod = event.metaKey || event.ctrlKey
  if (hotkey.mod !== mod) return false
  if (hotkey.alt !== event.altKey) return false
  // A `?` needs Shift on most layouts, so a descriptor that names the *character*
  // does not also get to insist on the modifier that produced it.
  if (hotkey.key.length === 1 && !/^[a-z0-9]$/.test(hotkey.key)) return true
  return hotkey.shift === event.shiftKey
}

/** Something the console must not steal keystrokes from. */
export interface TargetLike {
  tagName?: string
  isContentEditable?: boolean
  closest?: (selector: string) => unknown
}

const TYPING_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

/**
 * Editors and terminals own their keyboard entirely.
 *
 * `.xterm` covers the PTY (guest shortcuts belong to the guest) and `.monaco-editor`
 * covers the file editor, which has its own several hundred bindings. Both are matched
 * by class rather than by React tree position because the keystroke arrives on whatever
 * DOM node those libraries chose to focus, which is not ours.
 */
export function isTypingTarget(target: TargetLike | null): boolean {
  if (target === null) return false
  if (target.isContentEditable === true) return true
  if (target.tagName !== undefined && TYPING_TAGS.has(target.tagName.toUpperCase())) return true
  if (target.closest === undefined) return false
  return target.closest('.xterm, .monaco-editor, [role="textbox"]') !== null
}

export interface ShortcutDoc {
  keys: readonly string[]
  label: string
  scope: string
}

/**
 * Every shortcut the console binds, in one list, because the help sheet has to be able
 * to go stale in review rather than silently in production. Panel-local bindings are
 * listed here too even though they are attached elsewhere: an operator looking for
 * "how do I run this cell" does not know or care which component owns the listener.
 */
export const SHORTCUTS: readonly ShortcutDoc[] = [
  { keys: ['mod', 'K'], label: 'Command palette', scope: 'Global' },
  { keys: ['?'], label: 'This shortcut list', scope: 'Global' },
  { keys: ['G', 'then', 'M'], label: 'Go to machines', scope: 'Global' },
  { keys: ['G', 'then', 'B'], label: 'Go to billing', scope: 'Global' },
  { keys: ['G', 'then', 'T'], label: 'Go to templates', scope: 'Global' },
  { keys: ['G', 'then', 'K'], label: 'Go to API keys', scope: 'Global' },
  { keys: ['G', 'then', 'W'], label: 'Go to webhooks', scope: 'Global' },
  { keys: ['G', 'then', 'C'], label: 'Go to schedules', scope: 'Global' },
  { keys: ['G', 'then', 'A'], label: 'Go to agents', scope: 'Global' },
  { keys: ['G', 'then', 'R'], label: 'Go to agent swarms', scope: 'Global' },
  { keys: ['G', 'then', 'D'], label: 'Go to agent credentials', scope: 'Global' },
  { keys: ['mod', 'Shift', 'N'], label: 'Create a VM', scope: 'Global' },
  { keys: ['Esc'], label: 'Close the dialog or palette', scope: 'Global' },
  { keys: ['mod', 'S'], label: 'Save the open file', scope: 'Editor' },
  { keys: ['mod', 'Enter'], label: 'Run the current cell', scope: 'Runner' },
  { keys: ['Shift', 'Enter'], label: 'Run and keep focus', scope: 'Runner' },
  { keys: ['mod', 'C'], label: 'Copy — passed through to the guest, never intercepted', scope: 'Terminal' },
]
