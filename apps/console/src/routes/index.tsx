import { createFileRoute, redirect } from '@tanstack/react-router'

import { CONSOLE_HOME_PATH } from '@corevelos/console-core/lib/console-home'

export const Route = createFileRoute('/')({
  beforeLoad: () => {
    throw redirect({ to: CONSOLE_HOME_PATH, search: {}, replace: true })
  },
})
