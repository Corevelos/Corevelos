import { createFileRoute } from '@tanstack/react-router'

import { SnapshotsPage, SnapshotsSearchSchema } from '@corevelos/console-core/pages/snapshots-page'

export const Route = createFileRoute('/snapshots')({
  validateSearch: SnapshotsSearchSchema,
  component: SnapshotsRoute,
})

function SnapshotsRoute() {
  const { sandboxId } = Route.useSearch()
  return <SnapshotsPage sandboxId={sandboxId} />
}
