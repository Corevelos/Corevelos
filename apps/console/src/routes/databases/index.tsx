import { createFileRoute } from '@tanstack/react-router'

import { DatabasesPage } from '@corevelos/console-core/pages/databases-page'

export const Route = createFileRoute('/databases/')({
  component: DatabasesRoute,
})

function DatabasesRoute() {
  return <DatabasesPage />
}
