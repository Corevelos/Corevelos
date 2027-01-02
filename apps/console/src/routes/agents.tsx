import { createFileRoute } from '@tanstack/react-router'
import { AgentsPage, AgentsSearchSchema } from '@corevelos/console-core/pages/agents-page'

export const Route = createFileRoute('/agents')({
  validateSearch: AgentsSearchSchema,
  component: AgentsRoute,
})

function AgentsRoute() {
  const { sandbox, conversation } = Route.useSearch()
  return <AgentsPage sandbox={sandbox} conversation={conversation} />
}
