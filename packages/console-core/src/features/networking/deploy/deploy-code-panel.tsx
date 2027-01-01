import { stripTrailingSlashes } from '../../../lib/text-normalize'
import { ChevronRight, Code2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { CopyButton } from '../../../components/ui/copy-button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs'
import { cn } from '../../../lib/utils'
import { REDACTED_ENV_VALUE } from '../../../lib/vm-creation'
import { useConsoleRuntime } from '../../../runtime/console-context'
import { resolveCodingAgentEndpoints } from '../../onboarding/onboarding-config'

export type DeploySnippetTab = 'curl' | 'json'

const OPEN_KEY = 'corevelos.deploy-app.code-open'
const TAB_KEY = 'corevelos.deploy-app.code-tab'

const TABS: readonly { id: DeploySnippetTab; label: string }[] = [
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

export interface DeploySnippetInput {
  readonly serviceId?: string
  readonly app?: {
    readonly projectId: string
    readonly name: string
    readonly mode: string
    readonly port?: number
    readonly cpu?: number
    readonly memory?: number
    readonly rootfsSize?: string
  }
  readonly environment: readonly {
    readonly op: 'set'
    readonly name: string
    readonly kind: 'variable' | 'secret'
    readonly value: string
  }[]
  readonly release: {
    readonly spec: Record<string, unknown>
    readonly autoDeploy?: boolean
    readonly prPreviews?: boolean
    readonly waitForCi?: boolean
    readonly cancelInProgress?: boolean
    readonly buildPaths?: readonly string[]
    readonly ignoredPaths?: readonly string[]
  }
}

function shellJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/'/g, `'\\''`)
}

/**
 * Builds runnable, secret-safe API equivalents of the console deploy. Secret
 * values are replaced with `<redacted>` while plain variables stay visible.
 */
export function buildDeploySnippets(
  apiUrl: string,
  input: DeploySnippetInput,
): Record<DeploySnippetTab, string> {
  const base = `${stripTrailingSlashes(apiUrl)}/api/v1/hosting/services`
  const changes = input.environment.map((entry) => ({
    op: entry.op,
    name: entry.name,
    kind: entry.kind,
    value: entry.kind === 'secret' ? REDACTED_ENV_VALUE : entry.value,
  }))
  const hasSecrets = input.environment.some((entry) => entry.kind === 'secret')
  const automation = {
    ...(input.release.autoDeploy !== undefined ? { autoDeploy: input.release.autoDeploy } : {}),
    ...(input.release.prPreviews !== undefined ? { prPreviews: input.release.prPreviews } : {}),
    ...(input.release.waitForCi !== undefined ? { waitForCi: input.release.waitForCi } : {}),
    ...(input.release.cancelInProgress !== undefined ? { cancelInProgress: input.release.cancelInProgress } : {}),
    ...(input.release.buildPaths !== undefined ? { buildPaths: [...input.release.buildPaths] } : {}),
    ...(input.release.ignoredPaths !== undefined ? { ignoredPaths: [...input.release.ignoredPaths] } : {}),
  }
  const releaseBody = {
    requestId: '$(uuidgen)',
    spec: input.release.spec,
    ...automation,
  }

  const lines: string[] = []
  if (hasSecrets) lines.push(`# Replace ${REDACTED_ENV_VALUE} with your secret values before running.`)
  const target = input.serviceId ?? '$SERVICE_ID'
  if (!input.serviceId && input.app) {
    lines.push(
      `# 1. Create the application`,
      `SERVICE_ID=$(curl -fsS -X POST '${base}' \\`,
      `  -H "Authorization: Bearer $COREVELOS_API_KEY" \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -d '${shellJson(input.app)}' | jq -r .id)`,
      '',
    )
  }
  if (!input.serviceId && changes.length > 0) {
    lines.push(
      `# ${input.app ? '2' : '1'}. Save environment variables`,
      `curl -fsS -X PATCH "${base}/${target}/environment" \\`,
      `  -H "Authorization: Bearer $COREVELOS_API_KEY" \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -d '${shellJson({ baseRevision: null, changes })}'`,
      '',
    )
  }
  const releaseStep = input.serviceId ? '' : `${changes.length > 0 ? '3' : '2'}. `
  // Inside single-quoted `-d '...'`, `"'"$(uuidgen)"'"` emits `"<uuid>"`.
  const releaseJson = JSON.stringify(
    {
      requestId: '__REQUEST_ID__',
      spec: input.release.spec,
      ...automation,
    },
    null,
    2,
  )
    .replace(/'/g, `'\\''`)
    .replace('"__REQUEST_ID__"', `"'` + `"$(uuidgen)"` + `'"`)

  lines.push(
    `# ${releaseStep}Deploy the release`,
    `curl -fsS -X POST "${base}/${target}/releases" \\`,
    `  -H "Authorization: Bearer $COREVELOS_API_KEY" \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d '${releaseJson}'`,
  )

  const jsonDoc: Record<string, unknown> = {
    ...(input.serviceId ? { serviceId: input.serviceId } : input.app ? { app: input.app } : {}),
    ...(changes.length > 0 ? { environment: changes } : {}),
    release: {
      spec: releaseBody.spec,
      ...automation,
    },
  }

  return {
    curl: lines.join('\n'),
    json: JSON.stringify(jsonDoc, null, 2),
  }
}

/**
 * "Deploy with the API": reproducible, secret-safe cURL and JSON for the exact
 * app & release configuration. Collapsed by default so beginners aren't
 * distracted; remembers its open state and tab for teams that automate deploys.
 */
export function DeployCodePanel({ input }: { input: DeploySnippetInput }) {
  const runtime = useConsoleRuntime()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<DeploySnippetTab>('curl')

  useEffect(() => {
    if (readStored(OPEN_KEY) === 'true') setOpen(true)
    const stored = readStored(TAB_KEY)
    if (TABS.some((item) => item.id === stored)) setTab(stored as DeploySnippetTab)
  }, [])

  const apiUrl = useMemo(() => resolveCodingAgentEndpoints({ edition: runtime.edition }).apiUrl, [runtime.edition])
  const snippets = useMemo(() => buildDeploySnippets(apiUrl, input), [apiUrl, input])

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
        className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover"
      >
        <Code2 className="size-3.5 shrink-0 text-text-muted" aria-hidden />
        <span className="min-w-0 flex-1 text-xs font-medium text-text-primary">Deploy with the API</span>
        <span className="shrink-0 text-[0.7rem] text-text-faint">cURL · JSON</span>
        <ChevronRight
          className={cn(
            'size-3.5 shrink-0 text-text-faint motion-safe:transition-transform motion-safe:duration-150',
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
              setTab(next as DeploySnippetTab)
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
                <pre className="max-h-72 overflow-auto rounded-md bg-surface-sunken p-3 font-mono text-[0.6875rem] leading-relaxed text-text-secondary ring-1 ring-border-subtle ring-inset">
                  {snippets[item.id]}
                </pre>
              </TabsContent>
            ))}
          </Tabs>
          <p className="mt-2 text-xs leading-relaxed text-text-muted">
            Reads your key from <code className="font-mono text-text-secondary">COREVELOS_API_KEY</code>.
            Secret values are never included.
            {!input.serviceId && input.environment.length > 0 ? (
              <> Saving environment variables requires a signed-in console session rather than an API key.</>
            ) : null}
          </p>
        </div>
      ) : null}
    </div>
  )
}
