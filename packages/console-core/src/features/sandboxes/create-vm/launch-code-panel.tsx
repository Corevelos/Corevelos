import type { CreateSandboxBodyInput } from '@corevelos/contract'
import { ChevronRight, Code2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { CopyButton } from '../../../components/ui/copy-button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs'
import { resolveCodingAgentEndpoints } from '../../onboarding/onboarding-config'
import { useConsoleRuntime } from '../../../runtime/console-context'
import { cn } from '../../../lib/utils'
import {
  LAUNCH_SNIPPET_LANGUAGES,
  buildLaunchSnippets,
  type LaunchSnippetLanguage,
} from '../../../lib/vm-creation'

const OPEN_KEY = 'corevelos.create-vm.code-open'
const LANGUAGE_KEY = 'corevelos.create-vm.code-language'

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
 * "Create with the API": the exact launch as runnable code, for teams that will
 * script it next. Collapsed by default so it never distracts first-time users;
 * the open state and language are remembered for the people who use it.
 */
export function LaunchCodePanel({ payload }: { payload: CreateSandboxBodyInput }) {
  const runtime = useConsoleRuntime()
  const [open, setOpen] = useState(false)
  const [language, setLanguage] = useState<LaunchSnippetLanguage>('curl')

  useEffect(() => {
    if (readStored(OPEN_KEY) === 'true') setOpen(true)
    const storedLanguage = readStored(LANGUAGE_KEY)
    if (LAUNCH_SNIPPET_LANGUAGES.some((item) => item.id === storedLanguage)) {
      setLanguage(storedLanguage as LaunchSnippetLanguage)
    }
  }, [])

  const apiUrl = useMemo(() => resolveCodingAgentEndpoints({ edition: runtime.edition }).apiUrl, [runtime.edition])
  const snippets = useMemo(() => buildLaunchSnippets(apiUrl, payload), [apiUrl, payload])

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
          <span className="block text-xs text-text-muted">Same launch as cURL, JavaScript or Python</span>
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
            value={language}
            onValueChange={(next) => {
              setLanguage(next as LaunchSnippetLanguage)
              writeStored(LANGUAGE_KEY, next)
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <TabsList aria-label="Code language">
                {LAUNCH_SNIPPET_LANGUAGES.map((item) => (
                  <TabsTrigger key={item.id} value={item.id}>
                    {item.label}
                  </TabsTrigger>
                ))}
              </TabsList>
              <CopyButton
                value={snippets[language]}
                label={`${LAUNCH_SNIPPET_LANGUAGES.find((item) => item.id === language)?.label ?? ''} snippet`}
                size="icon-xs"
              />
            </div>
            {LAUNCH_SNIPPET_LANGUAGES.map((item) => (
              <TabsContent key={item.id} value={item.id} className="mt-2">
                <pre className="max-h-72 overflow-auto rounded-md bg-surface-sunken p-3 font-mono text-[0.6875rem] leading-relaxed text-text-secondary ring-1 ring-border-subtle ring-inset">
                  {snippets[item.id]}
                </pre>
              </TabsContent>
            ))}
          </Tabs>
          <p className="mt-2 text-xs leading-relaxed text-text-muted">
            Reads your key from <code className="font-mono text-text-secondary">COREVELOS_API_KEY</code>.
            Environment variable values are never included.
          </p>
        </div>
      ) : null}
    </div>
  )
}
