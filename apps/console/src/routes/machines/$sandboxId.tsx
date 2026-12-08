import { createFileRoute } from '@tanstack/react-router'

import { WorkspaceSearchSchema } from '@corevelos/console-core/lib/core-url-state'
import { SandboxDetailPage } from '@corevelos/console-core/pages/sandbox-detail-page'

export const Route = createFileRoute('/machines/$sandboxId')({
  validateSearch: WorkspaceSearchSchema,
  component: SandboxDetailRoute,
})

function SandboxDetailRoute() {
  const { sandboxId } = Route.useParams()
  const search = Route.useSearch()
  return <SandboxDetailPage sandboxId={sandboxId} search={search} />
}
