import { createFileRoute } from '@tanstack/react-router'

import {
  DatabaseDetailPage,
  DatabaseDetailSearchSchema,
} from '@corevelos/console-core/pages/database-detail-page'

export const Route = createFileRoute('/databases/$databaseId')({
  validateSearch: DatabaseDetailSearchSchema,
  component: DatabaseDetailRoute,
})

function DatabaseDetailRoute() {
  const { databaseId } = Route.useParams()
  const { tab } = Route.useSearch()
  return <DatabaseDetailPage databaseId={databaseId} tab={tab} />
}
