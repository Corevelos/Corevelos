import { createFileRoute, redirect } from '@tanstack/react-router'

import { canonicalMachineFleet, parseFleetLocation } from '@corevelos/console-core/lib/core-url-state'

export const Route = createFileRoute('/hosting')({
  validateSearch: parseFleetLocation,
  beforeLoad: ({ search }) => {
    throw redirect({ to: '/machines', ...canonicalMachineFleet(search), replace: true })
  },
})
