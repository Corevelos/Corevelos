import { createFileRoute } from '@tanstack/react-router'

import { WebhooksPage, WebhooksSearchSchema } from '@corevelos/console-core/pages/webhooks-page'

export const Route = createFileRoute('/webhooks')({
  validateSearch: WebhooksSearchSchema,
  component: WebhooksRoute,
})

function WebhooksRoute() {
  const { webhook } = Route.useSearch()
  return <WebhooksPage selected={webhook} />
}
