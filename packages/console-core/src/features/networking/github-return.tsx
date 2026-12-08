import { GitHubConnectCallbackSchema, GitHubConnectResultSchema } from '@corevelos/contract'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ConsoleLink, useConsoleNavigate } from '../../runtime/console-link'
import { useEffect, useRef } from 'react'
import { PageBody, PageHeader, PageShell } from '../../components/layout/page'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Spinner } from '../../components/ui/spinner'
import { apiRequest } from '../../lib/api/client'
import { describeError } from '../../lib/api/errors'
import type { FleetSearch } from '../../lib/core-url-state'
import { githubHostingPath, hostingKeys } from './api'

export function GitHubReturn({ search }: { search: FleetSearch }) {
  const navigate = useConsoleNavigate()
  const client = useQueryClient()
  const started = useRef(false)
  const finish = useMutation({
    mutationFn: async () => {
      const payload = GitHubConnectCallbackSchema.parse({
        state: search.githubState,
        code: search.githubCode,
        installationId: search.githubInstallationId,
        setupAction: search.githubSetupAction,
      })
      const result = await apiRequest(GitHubConnectResultSchema, {
        method: 'POST',
        path: `${githubHostingPath}/callback`,
        body: payload,
        signal: AbortSignal.timeout(40_000),
      })
      await client.invalidateQueries({ queryKey: hostingKeys.githubInstallations })
      if (result.serviceId) {
        await navigate({
          to: '/machines',
          search: {
            project: result.projectId ?? undefined,
            service: result.serviceId,
            section: 'deployments',
          },
          replace: true,
        })
        return
      }
      await navigate({
        to: '/machines',
        search: {
          project: result.projectId ?? undefined,
          deployGitHub: result.status === 'connected' ? true : undefined,
        },
        replace: true,
      })
    },
  })
  const complete = finish.mutate
  useEffect(() => {
    if (!started.current) {
      started.current = true
      complete()
    }
  }, [complete])

  return (
    <PageShell>
      <PageHeader><div><h1>GitHub connection</h1></div></PageHeader>
      <PageBody contentClassName="max-w-3xl">
        {finish.error ? (
          <Alert variant="danger" title="Could not finish connecting GitHub">
            {describeError(finish.error).hint ?? describeError(finish.error).title}
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={() => finish.mutate()}>Retry</Button>
              <Button asChild size="sm" variant="ghost"><ConsoleLink to="/machines">Back to Machines</ConsoleLink></Button>
            </div>
          </Alert>
        ) : <Spinner label="Connecting GitHub repositories" />}
      </PageBody>
    </PageShell>
  )
}
