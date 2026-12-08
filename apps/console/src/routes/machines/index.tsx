import { createFileRoute, redirect } from '@tanstack/react-router'

import { canonicalMachineFleet, parseFleetLocation } from '@corevelos/console-core/lib/core-url-state'
import { MachinesPage } from '@corevelos/console-core/pages/machines-page'

export const Route = createFileRoute('/machines/')({
  validateSearch: parseFleetLocation,
  beforeLoad: ({ search }) => {
    if (search.view === 'networking' || search.networkQuery !== undefined) {
      throw redirect({ to: '/machines', ...canonicalMachineFleet(search), replace: true })
    }
  },
  component: MachinesRoute,
})

function MachinesRoute() {
  const search = Route.useSearch()
  return <MachinesPage search={search} />
}
