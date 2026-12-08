import { createFileRoute } from '@tanstack/react-router'

import { CoreKeysSearchSchema } from '@corevelos/console-core/lib/core-url-state'
import { KeysPage } from '@corevelos/console-core/pages/keys-page'

export const Route = createFileRoute('/keys')({
  validateSearch: CoreKeysSearchSchema,
  component: KeysRoute,
})

function KeysRoute() {
  const search = Route.useSearch()
  return <KeysPage search={search} />
}
