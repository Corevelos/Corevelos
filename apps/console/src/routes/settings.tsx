import { createFileRoute } from '@tanstack/react-router'

import { SettingsSearchSchema } from '@corevelos/console-core/features/settings/settings-model'
import { SettingsPage } from '@corevelos/console-core/features/settings/settings-page'

export const Route = createFileRoute('/settings')({
  validateSearch: SettingsSearchSchema,
  component: SettingsRoute,
})

function SettingsRoute() {
  const { section } = Route.useSearch()
  return <SettingsPage section={section ?? 'account'} />
}
