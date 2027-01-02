import { createFileRoute } from '@tanstack/react-router'
import { SwarmsPage, SwarmsSearchSchema } from '@corevelos/console-core/pages/swarms-page'

export const Route = createFileRoute('/swarms')({
  validateSearch: SwarmsSearchSchema,
  component: SwarmsRoute,
})

function SwarmsRoute() {
  const { swarm, status } = Route.useSearch()
  return <SwarmsPage swarm={swarm} status={status} />
}
