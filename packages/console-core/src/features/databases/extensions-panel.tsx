import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Blocks } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { Badge } from '../../components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card'
import { ErrorAlert } from '../../components/ui/error-alert'
import { Input } from '../../components/ui/input'
import { Skeleton } from '../../components/ui/skeleton'
import { Switch } from '../../components/ui/switch'
import {
  databaseKeys,
  disableDatabaseExtension,
  enableDatabaseExtension,
  useDatabaseExtensions,
} from './api'

const CATEGORIES = ['all', 'ai', 'geospatial', 'search', 'security', 'monitoring', 'scheduling', 'utility'] as const

export function ExtensionsPanel({ databaseId }: { databaseId: string }) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>('all')
  const query = useDatabaseExtensions(databaseId)

  const toggleMutation = useMutation({
    mutationFn: ({ name, enable }: { name: string; enable: boolean }) =>
      enable ? enableDatabaseExtension(databaseId, { name }) : disableDatabaseExtension(databaseId, name),
    onSuccess: (data, vars) => {
      queryClient.setQueryData(databaseKeys.extensions(databaseId), data)
      toast.success(`Extension "${vars.name}" ${vars.enable ? 'enabled' : 'disabled'}.`)
    },
  })

  const filtered = (query.data?.extensions ?? []).filter((ext) => {
    if (category !== 'all' && ext.category !== category) return false
    if (search.trim()) {
      const q = search.trim().toLowerCase()
      return ext.name.toLowerCase().includes(q) || ext.description.toLowerCase().includes(q)
    }
    return true
  })

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle className="flex items-center gap-2">
            <Blocks className="size-4 text-tone-brand" aria-hidden />
            PostgreSQL Extensions
          </CardTitle>
          <CardDescription>
            Enable curated extensions like pgvector, PostGIS, pg_cron, and pg_trgm in one click — no superuser credentials needed.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {toggleMutation.isError ? <ErrorAlert error={toggleMutation.error} /> : null}

        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="max-w-xs"
            placeholder="Search extensions (e.g. vector, postgis)..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search extensions"
          />
          <div className="flex flex-wrap items-center gap-1">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`rounded px-2 py-1 text-xs capitalize transition-colors ${
                  category === cat
                    ? 'bg-brand-500/15 text-tone-brand ring-1 ring-brand-500/40'
                    : 'bg-surface-sunken text-text-muted ring-1 ring-border-subtle hover:text-text-primary'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {query.isPending ? (
          <Skeleton className="h-48 w-full" />
        ) : query.isError ? (
          <ErrorAlert error={query.error} />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {filtered.map((ext) => (
              <div
                key={ext.name}
                className="flex items-start justify-between gap-3 rounded-md bg-surface-sunken p-3 ring-1 ring-border-subtle"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-medium text-text-primary">{ext.name}</span>
                    <Badge variant="outline">{ext.category}</Badge>
                    {ext.installed && ext.installedVersion ? (
                      <Badge variant="running">v{ext.installedVersion}</Badge>
                    ) : null}
                  </div>
                  <p className="text-xs text-text-muted">{ext.description}</p>
                </div>
                <Switch
                  aria-label={`Toggle ${ext.name}`}
                  checked={ext.installed}
                  disabled={!ext.curated || toggleMutation.isPending}
                  onCheckedChange={(checked) => toggleMutation.mutate({ name: ext.name, enable: checked })}
                />
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
