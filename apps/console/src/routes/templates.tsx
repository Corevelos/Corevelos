import { createFileRoute } from '@tanstack/react-router'

import { TemplatesSearchSchema } from '@corevelos/console-core/lib/core-url-state'
import { TemplatesPage } from '@corevelos/console-core/pages/templates-page'

export const Route = createFileRoute('/templates')({
  validateSearch: TemplatesSearchSchema,
  component: TemplatesRoute,
})

function TemplatesRoute() {
  const search = Route.useSearch()
  return <TemplatesPage search={search} />
}
