import { HostedEnvNameSchema } from '@corevelos/contract'
import { ClipboardPaste, Eye, EyeOff, KeyRound, Lock, LockOpen, Plus, Sparkles, X } from 'lucide-react'
import { useRef, useState } from 'react'

import { Button } from '../../../components/ui/button'
import { Input, Textarea } from '../../../components/ui/input'
import { cn } from '../../../lib/utils'

export interface EnvDraft {
  id: string
  name: string
  value: string
  secret: boolean
}

export const MAX_ENV_ENTRIES = 120

let sequence = 0
export function newEnvDraft(partial: Partial<EnvDraft> = {}): EnvDraft {
  sequence += 1
  return { id: `env-${sequence}`, name: '', value: '', secret: true, ...partial }
}

function parseDoubleQuotedDotenv(raw: string): string | undefined {
  let out = ''
  let i = 1
  while (i < raw.length) {
    const ch = raw[i]!
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!
      if (next === 'n') out += '\n'
      else if (next === 'r') out += '\r'
      else if (next === 't') out += '\t'
      else if (next === '"' || next === '\\') out += next
      else out += `\\${next}`
      i += 2
      continue
    }
    if (ch === '"') {
      const rest = raw.slice(i + 1).trim()
      if (rest === '' || rest.startsWith('#')) return out
      return undefined
    }
    out += ch
    i += 1
  }
  return undefined
}

function parseSingleQuotedDotenv(raw: string): string | undefined {
  const end = raw.indexOf("'", 1)
  if (end < 0) return undefined
  const rest = raw.slice(end + 1).trim()
  if (rest === '' || rest.startsWith('#')) return raw.slice(1, end)
  return undefined
}

function stripDotenvInlineComment(value: string): string {
  for (let i = 1; i < value.length; i += 1) {
    if (value.charCodeAt(i) === 35) {
      const previous = value.charAt(i - 1)
      if (previous !== '' && previous.trim() === '') return value.slice(0, i).trimEnd()
    }
  }
  return value
}

function isValidEnvName(name: string): boolean {
  const first = name.charCodeAt(0)
  const firstOk = first === 95 || (first >= 65 && first <= 90) || (first >= 97 && first <= 122)
  if (!firstOk) return false
  for (let i = 1; i < name.length; i += 1) {
    const code = name.charCodeAt(i)
    const ok = code === 95 || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    if (!ok) return false
  }
  return true
}

/** Splits pasted dotenv text into entries; returns undefined when it is not dotenv-shaped. */
export function parseDotenv(text: string): { name: string; value: string }[] | undefined {
  if (!/[=\n]/.test(text)) return undefined
  const entries: { name: string; value: string }[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmedLine = line.trim()
    if (trimmedLine === '') continue
    const assignment = trimmedLine.startsWith('export ')
      ? trimmedLine.slice('export '.length).trimStart()
      : trimmedLine
    const equalsIndex = assignment.indexOf('=')
    if (equalsIndex <= 0) continue
    const name = assignment.slice(0, equalsIndex).trim()
    if (name === '' || !isValidEnvName(name)) continue
    const raw = assignment.slice(equalsIndex + 1).trim()
    let value: string
    const parsedQuoted = raw.startsWith('"')
      ? parseDoubleQuotedDotenv(raw)
      : raw.startsWith("'")
        ? parseSingleQuotedDotenv(raw)
        : undefined
    if (parsedQuoted !== undefined) value = parsedQuoted
    else value = stripDotenvInlineComment(raw)
    entries.push({ name, value })
  }
  return entries.length > 0 ? entries : undefined
}

/** Adds or updates entries by name, keeping existing rows (and their secret flag) in place. */
export function mergeEnvDrafts(drafts: readonly EnvDraft[], incoming: readonly { name: string; value: string }[]): EnvDraft[] {
  const next = drafts.filter((draft) => draft.name.trim() || draft.value)
  for (const entry of incoming) {
    const existing = next.findIndex((draft) => draft.name.trim() === entry.name)
    if (existing >= 0) next[existing] = { ...next[existing]!, value: entry.value }
    else next.push(newEnvDraft({ name: entry.name, value: entry.value }))
  }
  return next
}

export function envDraftError(draft: EnvDraft, drafts: readonly EnvDraft[]): string | undefined {
  const name = draft.name.trim()
  if (!name && !draft.value) return undefined
  if (!name) return 'Add a name for this value.'
  const parsed = HostedEnvNameSchema.safeParse(name)
  if (!parsed.success) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
      ? parsed.error.issues[0]?.message ?? 'This name is reserved.'
      : 'Use letters, numbers and underscores, starting with a letter or underscore.'
  }
  if (drafts.filter((other) => other.name.trim() === name).length > 1) return 'This name is used more than once.'
  if (draft.value.length > 16_384) return 'Values can be up to 16 KB.'
  if (draft.value.includes('\0')) return 'Values cannot contain a NUL byte.'
  return undefined
}

/**
 * Environment variables for the first deploy. Paste a whole `.env` anywhere,
 * accept suggestions read from the repository's example file, and mark values
 * secret so they are write-only after saving.
 */
export function EnvironmentEditor({
  drafts,
  onChange,
  suggestions = [],
  suggestionSource,
  disabled,
}: {
  drafts: readonly EnvDraft[]
  onChange: (next: EnvDraft[]) => void
  suggestions?: readonly string[]
  suggestionSource?: string
  disabled?: boolean
}) {
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set())
  const [pasting, setPasting] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const valueRefs = useRef(new Map<string, HTMLInputElement>())
  const used = new Set(drafts.map((draft) => draft.name.trim()))
  const pending = suggestions.filter((key) => !used.has(key))
  const full = drafts.length >= MAX_ENV_ENTRIES
  const parsedPaste = pasting ? parseDotenv(pasteText) : undefined

  const update = (id: string, patch: Partial<EnvDraft>) =>
    onChange(drafts.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft)))

  const addSuggested = (keys: readonly string[]) => {
    const added = keys.slice(0, MAX_ENV_ENTRIES - drafts.length).map((name) => newEnvDraft({ name }))
    onChange([...drafts.filter((draft) => draft.name.trim() || draft.value), ...added])
    const first = added[0]
    if (first) requestAnimationFrame(() => valueRefs.current.get(first.id)?.focus())
  }

  return (
    <div className="space-y-3">
      {pending.length > 0 ? (
        <div className="rounded-lg bg-brand-500/8 p-3 ring-1 ring-brand-500/20 ring-inset">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-xs font-medium text-text-primary">
              <Sparkles className="size-3.5 text-tone-brand" aria-hidden />
              {pending.length} {pending.length === 1 ? 'variable' : 'variables'} found in{' '}
              <code className="font-mono text-text-secondary">{suggestionSource ?? '.env.example'}</code>
            </p>
            <Button type="button" size="xs" variant="ghost" disabled={disabled || full} onClick={() => addSuggested(pending)}>
              Add all
            </Button>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {pending.slice(0, 24).map((key) => (
              <button
                key={key}
                type="button"
                disabled={disabled || full}
                onClick={() => addSuggested([key])}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-surface-base px-2 py-1 font-mono text-[0.6875rem] text-text-secondary ring-1 ring-border-default ring-inset transition-colors hover:bg-surface-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="size-3" aria-hidden />
                {key}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {drafts.length > 0 ? (
        <div className="space-y-2" role="list" aria-label="Environment variables">
          {drafts.map((draft) => {
            const error = envDraftError(draft, drafts)
            const shown = !draft.secret || revealed.has(draft.id)
            return (
              <div key={draft.id} role="listitem" className="space-y-1">
                <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
                  <Input
                    aria-label="Variable name"
                    aria-invalid={error ? true : undefined}
                    value={draft.name}
                    disabled={disabled}
                    placeholder="NAME"
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="characters"
                    onChange={(event) => update(draft.id, { name: event.target.value.replace(/\s/g, '') })}
                    onPaste={(event) => {
                      // A plain name pastes normally; KEY=value or multi-line text becomes rows.
                      const parsed = parseDotenv(event.clipboardData.getData('text'))
                      if (!parsed) return
                      event.preventDefault()
                      onChange(mergeEnvDrafts(drafts, parsed).slice(0, MAX_ENV_ENTRIES))
                    }}
                    className="h-9 font-mono text-xs"
                  />
                  <div className="relative">
                    <Input
                      ref={(node) => {
                        if (node) valueRefs.current.set(draft.id, node)
                        else valueRefs.current.delete(draft.id)
                      }}
                      aria-label={`Value for ${draft.name || 'variable'}`}
                      type={shown ? 'text' : 'password'}
                      value={draft.value}
                      disabled={disabled}
                      placeholder="value"
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(event) => update(draft.id, { value: event.target.value })}
                      className="h-9 pr-9 font-mono text-xs"
                    />
                    {draft.secret ? (
                      <button
                        type="button"
                        aria-label={shown ? 'Hide value' : 'Show value'}
                        onClick={() =>
                          setRevealed((current) => {
                            const next = new Set(current)
                            if (next.has(draft.id)) next.delete(draft.id)
                            else next.add(draft.id)
                            return next
                          })
                        }
                        className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary"
                      >
                        {shown ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
                      </button>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-pressed={draft.secret}
                      aria-label={draft.secret ? 'Secret: value is write-only after saving' : 'Plain variable: value stays readable'}
                      title={draft.secret ? 'Secret — hidden after saving' : 'Plain — readable after saving'}
                      disabled={disabled}
                      onClick={() => update(draft.id, { secret: !draft.secret })}
                      className={cn(
                        'flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-50',
                        draft.secret ? 'text-tone-brand' : 'text-text-muted',
                      )}
                    >
                      {draft.secret ? <Lock className="size-3.5" aria-hidden /> : <LockOpen className="size-3.5" aria-hidden />}
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${draft.name || 'variable'}`}
                      disabled={disabled}
                      onClick={() => onChange(drafts.filter((item) => item.id !== draft.id))}
                      className="flex size-8 cursor-pointer items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <X className="size-3.5" aria-hidden />
                    </button>
                  </div>
                </div>
                {error ? (
                  <p role="alert" className="text-xs text-state-error">
                    {error}
                  </p>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="flex items-start gap-3 rounded-lg border border-dashed border-border-default px-3.5 py-3">
          <KeyRound className="mt-0.5 size-4 shrink-0 text-text-muted" aria-hidden />
          <p className="text-xs leading-relaxed text-text-muted">
            API keys, database URLs and other settings your app reads at build time and runtime. Tip: paste a whole{' '}
            <code className="font-mono text-text-secondary">.env</code> file into a name field to add everything at once.
          </p>
        </div>
      )}

      {pasting ? (
        <div className="space-y-2 rounded-lg border border-border-default bg-surface-sunken/50 p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-text-primary">
              Paste a <code className="font-mono">.env</code> block
            </p>
            <button
              type="button"
              onClick={() => {
                setPasting(false)
                setPasteText('')
              }}
              className="cursor-pointer text-xs text-text-muted transition-colors hover:text-text-primary"
            >
              Cancel
            </button>
          </div>
          <Textarea
            aria-label="Paste .env contents"
            value={pasteText}
            disabled={disabled}
            onChange={(event) => setPasteText(event.target.value)}
            rows={4}
            spellCheck={false}
            autoComplete="off"
            placeholder={'DATABASE_URL=postgres://...\nAPI_KEY=sk_live_...'}
            className="min-h-24 bg-surface-control font-mono text-xs leading-relaxed"
          />
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-text-muted">
              {parsedPaste
                ? `${parsedPaste.length} ${parsedPaste.length === 1 ? 'variable' : 'variables'} detected. Added as secrets.`
                : 'One KEY=value per line. Comments starting with # are ignored.'}
            </p>
            <Button
              type="button"
              size="xs"
              variant="primary"
              disabled={disabled || !parsedPaste?.length}
              onClick={() => {
                if (!parsedPaste) return
                onChange(mergeEnvDrafts(drafts, parsedPaste).slice(0, MAX_ENV_ENTRIES))
                setPasteText('')
                setPasting(false)
              }}
            >
              Add {parsedPaste?.length ?? 0} {parsedPaste?.length === 1 ? 'variable' : 'variables'}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled || full}
            onClick={() => {
              const draft = newEnvDraft()
              onChange([...drafts, draft])
            }}
          >
            <Plus className="size-3.5" aria-hidden />
            Add variable
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled || full}
            onClick={() => setPasting((open) => !open)}
          >
            <ClipboardPaste className="size-3.5" aria-hidden />
            Paste .env
          </Button>
        </div>
        <p className="text-xs text-text-muted">
          <Lock className="mr-1 inline size-3 align-[-2px] text-tone-brand" aria-hidden />
          Secrets are encrypted and write-only after saving.
        </p>
      </div>
    </div>
  )
}
