import { createFileRoute } from '@tanstack/react-router'
import {
  CredentialsPage,
  CredentialsSearchSchema,
} from '@corevelos/console-core/pages/credentials-page'

export const Route = createFileRoute('/credentials')({
  validateSearch: CredentialsSearchSchema,
  component: CredentialsRoute,
})

function CredentialsRoute() {
  const { login } = Route.useSearch()
  return <CredentialsPage login={login} />
}
