import { createFileRoute } from '@tanstack/react-router'

import { VolumesPage, VolumesSearchSchema } from '@corevelos/console-core/pages/volumes-page'

export const Route = createFileRoute('/volumes')({
  validateSearch: VolumesSearchSchema,
  component: VolumesRoute,
})

function VolumesRoute() {
  const { volume } = Route.useSearch()
  return <VolumesPage inspected={volume} />
}
