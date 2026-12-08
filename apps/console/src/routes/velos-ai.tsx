import { createFileRoute } from '@tanstack/react-router'

import { VelosAiPage, VelosSearchSchema } from '@corevelos/console-core/pages/velos-ai-page'

export const Route = createFileRoute('/velos-ai')({
  validateSearch: VelosSearchSchema,
  component: VelosAiRoute,
})

function VelosAiRoute() {
  const { c } = Route.useSearch()
  return <VelosAiPage c={c} />
}
