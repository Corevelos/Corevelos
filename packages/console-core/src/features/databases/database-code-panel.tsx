import type { CreateDatabaseBodyInput } from '@corevelos/contract'
import { ChevronRight, Code2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { CopyButton } from '../../components/ui/copy-button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { cn } from '../../lib/utils'
import { useConsoleRuntime } from '../../runtime/console-context'
import { resolveCodingAgentEndpoints } from '../onboarding/onboarding-config'
import { buildDatabaseApiSnippets, type DatabaseSnippetTab } from './database-creation'

const OPEN_KEY = 'corevelos.create-database.code-open'
const TAB_KEY = 'corevelos.create-database.code-tab'

const TABS: readonly { id: DatabaseSnippetTab; label: string }[] = [
  { id: 'curl', label: 'cURL' },
  { id: 'json', label: 'JSON' },
]

function readStored(key: string): string | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStored(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* Private mode or storage disabled: the preference simply does not persist. */
  }
}

/**
 * "Create with the API": reproducible cURL and JSON matching the exact
 * `POST /api/v1/databases` configuration. Collapsed by default so beginners
 * stay focused; remembers open state and selected format in localStorage.
 */
export function DatabaseCodePanel({ payload }: { payload: CreateDatabaseBodyInput }) {
  const runtime = useConsoleRuntime()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<DatabaseSnippetTab>('curl')

  useEffect(() => {
    if (readStored(OPEN_KEY) === 'true') setOpen(true)
    const stored = readStored(TAB_KEY)
    if (TABS.some((item) => item.id === stored)) setTab(stored as DatabaseSnippetTab)
  }, [])

  const apiUrl = useMemo(
    () => resolveCodingAgentEndpoints({ edition: runtime.edition }).apiUrl,
    [runtime.edition],
  )
  const snippets = useMemo(() => buildDatabaseApiSnippets(apiUrl, payload), [apiUrl, payload])

  return (
    <div className="rounded-xl border border-border-default bg-surface-base">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen((current) => {
            writeStored(OPEN_KEY, String(!current))
            return !current
          })
        }}
        className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-4 py-3 text-left transition-colors hover:bg-surface-hover"
      >
        <Code2 className="size-4 shrink-0 text-text-muted" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-text-primary">Create with the API</span>
          <span className="block text-xs text-text-muted">Same database as cURL or JSON</span>
        </span>
        <ChevronRight
          className={cn(
            'size-4 shrink-0 text-text-faint motion-safe:transition-transform motion-safe:duration-150',
            open && 'rotate-90',
          )}
          aria-hidden
        />
      </button>

      {open ? (
        <div className="border-t border-border-subtle p-3">
          <Tabs
            value={tab}
            onValueChange={(next) => {
              setTab(next as DatabaseSnippetTab)
              writeStored(TAB_KEY, next)
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <TabsList aria-label="Snippet format">
                {TABS.map((item) => (
                  <TabsTrigger key={item.id} value={item.id}>
                    {item.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              <CopyButton
                value={snippets[tab]}
                label={`${TABS.find((item) => item.id === tab)?.label ?? ''} snippet`}
                size="icon-xs"
              />
            </div>
            {TABS.map((item) => (
              <TabsContent key={item.id} value={item.id} className="mt-2">
                <pre
                  role="region"
                  aria-label={`${item.label} API snippet`}
                  tabIndex={0}
                  className="max-h-72 overflow-auto rounded-md bg-surface-sunken p-3 font-mono text-[0.6875rem] leading-relaxed text-text-secondary ring-1 ring-border-subtle ring-inset"
                >
                  <code>{snippets[item.id]}</code>
                </pre>
              </TabsContent>
            ))}
          </Tabs>
          <p className="mt-2 text-xs leading-relaxed text-text-muted">
            Reads your key from <code className="font-mono text-text-secondary">COREVELOS_API_KEY</code>.
            Credentials are generated server-side and returned once in the response.
          </p>
        </div>
      ) : null}
    </div>
  )
}
