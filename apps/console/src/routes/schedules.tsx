import { createFileRoute } from '@tanstack/react-router'

import { SchedulesPage, SchedulesSearchSchema } from '@corevelos/console-core/pages/schedules-page'

export const Route = createFileRoute('/schedules')({
  validateSearch: SchedulesSearchSchema,
  component: SchedulesRoute,
})

function SchedulesRoute() {
  const { schedule } = Route.useSearch()
  return <SchedulesPage selected={schedule} />
}
