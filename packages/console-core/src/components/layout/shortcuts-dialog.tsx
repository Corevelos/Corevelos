import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog'
import { Kbd } from '../ui/kbd'
import { SHORTCUTS } from '../../lib/hotkeys'

/**
 * The keyboard layer, written down.
 *
 * Generated from `SHORTCUTS` rather than retyped, so a binding that is added without a
 * line in this list is impossible — an undocumented shortcut is a shortcut nobody uses.
 *
 * `mod` is matched from either Meta or Control (no platform sniff, because a browser can
 * lie about the platform and both keys are unambiguous), but it has to be *drawn* as one
 * key or the other. That is the one place a platform guess is harmless: guessing wrong
 * shows the wrong glyph for a shortcut that still works.
 */

const APPLE =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent)

export function keyLabel(key: string): string {
  if (key === 'mod') return APPLE ? '⌘' : 'Ctrl'
  if (key === 'Shift') return APPLE ? '⇧' : 'Shift'
  if (key === 'Enter') return '↵'
  return key
}

/** A drawn shortcut. `then` renders as a word, because it is one. */
export function KeySequence({ keys }: { keys: readonly string[] }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {keys.map((key, index) =>
        key === 'then' ? (
          <span key={`then-${index}`} className="text-xs text-text-faint">
            then
          </span>
        ) : (
          <Kbd key={`${key}-${index}`}>{keyLabel(key)}</Kbd>
        ),
      )}
    </span>
  )
}

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const scopes = [...new Set(SHORTCUTS.map((shortcut) => shortcut.scope))]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Global bindings are ignored while a text field, the editor or the terminal has
            focus — the guest sees those keys instead.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 overflow-y-auto">
          {scopes.map((scope) => (
            <section key={scope} className="flex flex-col gap-1">
              <h3 className="text-xs font-medium tracking-wide text-text-faint uppercase">
                {scope}
              </h3>
              <dl className="flex flex-col">
                {SHORTCUTS.filter((shortcut) => shortcut.scope === scope).map((shortcut) => (
                  <div
                    key={`${scope}-${shortcut.keys.join('-')}`}
                    className="flex items-baseline justify-between gap-4 border-b border-border-subtle py-1.5 last:border-b-0"
                  >
                    <dt className="text-sm text-text-secondary">{shortcut.label}</dt>
                    <dd>
                      <KeySequence keys={shortcut.keys} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
