import type {
  AgentCredentialAccount,
  AgentCredentialId,
  AgentCredentialProfile,
  AgentCredentialProvider,
  TestAgentCredentialAccountResponse,
} from '@corevelos/contract'
import { z } from 'zod'
import {
  CheckCircle2,
  CircleAlert,
  KeyRound,
  Link2,
  Pencil,
  Plus,
  ShieldCheck,
  Star,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { ConfirmDialog } from '../components/confirm-dialog'
import { PageBody, PageHeader, PageShell } from '../components/layout/page'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card'
import { EmptyState } from '../components/ui/empty-state'
import { ErrorAlert } from '../components/ui/error-alert'
import { Skeleton } from '../components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '../components/ui/table'
import { AddAgentCredentialDialog } from '../features/credentials/add-account-dialog'
import {
  useActivateAgentCredentialAccount,
  useAgentCredentialProfiles,
  useAgentCredentialProviders,
  useDeleteAgentCredentialAccount,
  useDeleteAgentCredentialProfile,
  useSetDefaultAgentCredentialProfile,
  useTestAgentCredentialAccount,
} from '../features/credentials/api'
import {
  CreateAgentCredentialProfileDialog,
  RenameAgentCredentialProfileDialog,
} from '../features/credentials/profile-dialogs'
import { StartAgentLoginDialog } from '../features/credentials/start-login-dialog'
import { SubscriptionLoginPanel } from '../features/credentials/subscription-login-panel'
import { describeError } from '../lib/api/errors'
import { formatAbsolute, formatRelative } from '../lib/format'
import { useConsoleNavigate } from '../runtime/console-link'

export const CredentialsSearchSchema = z.object({
  login: z.string().trim().min(1).max(100).optional(),
})

const KIND_LABELS: Record<AgentCredentialProvider['kind'], string> = {
  subscription: 'Subscription',
  'api-key': 'API key',
  login: 'Login file',
  cloud: 'Cloud credential',
  token: 'Access token',
}

function providerLabel(providers: readonly AgentCredentialProvider[], id: AgentCredentialId): string {
  return providers.find((provider) => provider.id === id)?.label ?? id
}

function accountLastUsed(account: AgentCredentialAccount): string {
  if (account.lastUsedAt === null) return 'Never'
  return formatRelative(account.lastUsedAt) ?? formatAbsolute(account.lastUsedAt)
}

/**
 * AI agent credentials: profiles of API keys, cloud credentials, and vendor
 * subscription sign-ins that agents receive for a turn.
 *
 * Secrets are write-only at this boundary. The list response contains only safe
 * display summaries, so nothing on this page can leak key or token material.
 */
export function CredentialsPage({ login }: { login?: string }) {
  const navigate = useConsoleNavigate()
  const providersQuery = useAgentCredentialProviders()
  const profilesQuery = useAgentCredentialProfiles()
  const providers = providersQuery.data ?? []
  const profiles = profilesQuery.data ?? []
  const totalAccounts = profiles.reduce((sum, profile) => sum + profile.accounts.length, 0)

  const [createOpen, setCreateOpen] = useState(false)
  const [renaming, setRenaming] = useState<AgentCredentialProfile | null>(null)
  const [loginDialogOpen, setLoginDialogOpen] = useState(false)
  const [addDialog, setAddDialog] = useState<{
    profileId?: string
    credentialId?: AgentCredentialId
  } | null>(null)
  const [deletingProfile, setDeletingProfile] = useState<AgentCredentialProfile | null>(null)
  const [deletingAccount, setDeletingAccount] = useState<{
    account: AgentCredentialAccount
    profile: AgentCredentialProfile
  } | null>(null)
  const [testResults, setTestResults] = useState<Record<string, TestAgentCredentialAccountResponse>>({})

  const setDefault = useSetDefaultAgentCredentialProfile()
  const deleteProfile = useDeleteAgentCredentialProfile()
  const deleteAccount = useDeleteAgentCredentialAccount()
  const activateAccount = useActivateAgentCredentialAccount()
  const testAccount = useTestAgentCredentialAccount()

  const loginProviders = providers.filter((provider) => provider.loginRelay)
  const dataReady = !profilesQuery.isPending && !providersQuery.isPending

  const setLoginSearch = (sessionId: string | undefined) =>
    void navigate({
      search: (previous) => ({ ...previous, login: sessionId }),
      replace: true,
    })

  const handleSetDefault = (profile: AgentCredentialProfile) => {
    setDefault.mutate(profile.id, {
      onSuccess: (updated) => toast.success(`“${updated.name}” is now the default profile.`),
      onError: (error) => toast.error(describeError(error).title),
    })
  }

  const handleActivate = (account: AgentCredentialAccount) => {
    activateAccount.mutate(account.id, {
      onSuccess: () => toast.success(`${account.label} is now active.`),
      onError: (error) => toast.error(describeError(error).title),
    })
  }

  const handleTest = (account: AgentCredentialAccount) => {
    testAccount.mutate(account.id, {
      onSuccess: (result) => {
        setTestResults((previous) => ({ ...previous, [account.id]: result }))
      },
      onError: (error) => toast.error(describeError(error).title),
    })
  }

  return (
    <PageShell>
      <PageHeader>
        <div>
          <h1>Agent credentials</h1>
          <p className="max-w-[70ch]">
            Profiles of API keys, cloud credentials, and Claude or ChatGPT subscription sign-ins.
            Agents receive a credential for a single turn, chosen by profile and harness, and
            secrets never leave the control plane in readable form.
          </p>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-xs text-text-faint">
            {profilesQuery.isPending
              ? 'Loading...'
              : `${profiles.length} profile${profiles.length === 1 ? '' : 's'} · ${totalAccounts} account${
                  totalAccounts === 1 ? '' : 's'
                }`}
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={!dataReady}
            onClick={() => setCreateOpen(true)}
          >
            <Plus className="size-3.5" aria-hidden />
            New profile
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={!dataReady || profiles.length === 0 || loginProviders.length === 0}
            onClick={() => setLoginDialogOpen(true)}
          >
            <Link2 className="size-3.5" aria-hidden />
            Connect subscription
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!dataReady || profiles.length === 0}
            onClick={() => setAddDialog({})}
          >
            <UserPlus className="size-3.5" aria-hidden />
            Add account
          </Button>
        </div>
      </PageHeader>

      <PageBody aria-label="Agent credentials content" className="flex flex-col gap-4">
        {login !== undefined ? (
          <SubscriptionLoginPanel sessionId={login} onClose={() => setLoginSearch(undefined)} />
        ) : null}

        {providersQuery.isError ? <ErrorAlert error={providersQuery.error} /> : null}
        {profilesQuery.isError ? (
          <ErrorAlert error={profilesQuery.error} title="Could not load credential profiles" />
        ) : null}

        {profilesQuery.isPending ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : profilesQuery.isError && profilesQuery.data === undefined ? null : profiles.length === 0 ? (
          <EmptyState
            className="rounded-lg border border-border-subtle bg-secondary-bg"
            icon={KeyRound}
            title="No credential profiles yet"
            description="Create a profile to store API keys or subscription sign-ins for your agents."
            action={
              <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" aria-hidden />
                New profile
              </Button>
            }
          />
        ) : (
          <div className="flex flex-col gap-4">
            {profiles.map((profile) => (
              <Card key={profile.id}>
                <CardHeader className="flex-wrap items-start gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle>{profile.name}</CardTitle>
                      {profile.isDefault ? (
                        <Badge variant="brand" size="sm">
                          Default
                        </Badge>
                      ) : null}
                      <Badge variant="outline" size="sm">
                        {profile.accounts.length} account{profile.accounts.length === 1 ? '' : 's'}
                      </Badge>
                    </div>
                    <p className="pt-1 font-mono text-xs text-text-faint">{profile.id}</p>
                  </div>

                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    {profile.isDefault ? null : (
                      <Button
                        variant="ghost"
                        size="xs"
                        loading={setDefault.isPending && setDefault.variables === profile.id}
                        onClick={() => handleSetDefault(profile)}
                      >
                        <Star className="size-3.5" aria-hidden />
                        Make default
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => setAddDialog({ profileId: profile.id })}
                    >
                      <Plus className="size-3.5" aria-hidden />
                      Add account
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => setRenaming(profile)}>
                      <Pencil className="size-3.5" aria-hidden />
                      Rename
                    </Button>
                    {profile.isDefault ? null : (
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-tone-danger"
                        onClick={() => setDeletingProfile(profile)}
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                        Delete
                      </Button>
                    )}
                  </div>
                </CardHeader>

                <CardContent>
                  {profile.accounts.length === 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-border-subtle bg-surface-sunken/50 px-4 py-4">
                      <div>
                        <p className="text-sm font-medium text-text-primary">
                          No accounts in this profile
                        </p>
                        <p className="pt-0.5 text-xs text-text-muted">
                          Add an API key, cloud credential, or connect a subscription. Prompts
                          naming this profile fail clearly until a matching account exists.
                        </p>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setAddDialog({ profileId: profile.id })}
                      >
                        <Plus className="size-3.5" aria-hidden />
                        Add account
                      </Button>
                    </div>
                  ) : (
                    <TableContainer aria-label={`${profile.name} accounts`}>
                      <Table className="min-w-[56rem]">
                        <TableHeader>
                          <TableRow>
                            <TableHead>Account</TableHead>
                            <TableHead>Provider</TableHead>
                            <TableHead>Summary</TableHead>
                            <TableHead className="w-36">Last used</TableHead>
                            <TableHead className="w-64">Actions</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {profile.accounts.map((account) => {
                            const provider = providers.find(
                              (entry) => entry.id === account.credentialId,
                            )
                            const result = testResults[account.id]
                            const testing =
                              testAccount.isPending && testAccount.variables === account.id
                            const activating =
                              activateAccount.isPending &&
                              activateAccount.variables === account.id
                            const metadataEntries = Object.entries(account.metadata).filter(
                              ([, value]) => value.length > 0,
                            )
                            const lastUsed = accountLastUsed(account)
                            return (
                              <TableRow key={account.id}>
                                <TableCell>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-medium text-text-primary">
                                      {account.label}
                                    </span>
                                    {account.active ? (
                                      <Badge variant="running" size="sm">
                                        Active
                                      </Badge>
                                    ) : null}
                                  </div>
                                  <p className="pt-0.5 font-mono text-xs text-text-faint">
                                    {account.id}
                                  </p>
                                </TableCell>

                                <TableCell>
                                  <p className="text-text-primary">
                                    {providerLabel(providers, account.credentialId)}
                                  </p>
                                  <p className="pt-0.5 text-xs text-text-muted">
                                    {provider ? KIND_LABELS[provider.kind] : account.credentialId}
                                  </p>
                                </TableCell>

                                <TableCell className="whitespace-normal">
                                  <p>{account.summary}</p>
                                  {metadataEntries.length > 0 ? (
                                    <p className="pt-0.5 break-all text-xs text-text-muted">
                                      {metadataEntries
                                        .map(([key, value]) => `${key}: ${value}`)
                                        .join(' · ')}
                                    </p>
                                  ) : null}
                                  {result !== undefined ? (
                                    <div
                                      className={`mt-2 rounded-md px-2.5 py-1.5 text-xs ring-1 ring-inset ${
                                        result.ok
                                          ? 'bg-state-running-bg text-state-running ring-state-running/25'
                                          : 'bg-state-error-bg text-tone-danger ring-danger-500/25'
                                      }`}
                                      role="status"
                                    >
                                      <div className="flex items-center gap-1.5 font-medium">
                                        {result.ok ? (
                                          <CheckCircle2 className="size-3.5" aria-hidden />
                                        ) : (
                                          <CircleAlert className="size-3.5" aria-hidden />
                                        )}
                                        <span>{result.ok ? 'Credential valid' : 'Credential failed'}</span>
                                      </div>
                                      <p className="pt-0.5 break-words">{result.message}</p>
                                      {result.envKeys.length > 0 ? (
                                        <p className="pt-1 font-mono text-[0.68rem] text-text-muted">
                                          env: {result.envKeys.join(', ')}
                                        </p>
                                      ) : null}
                                      {result.loginFiles.length > 0 ? (
                                        <p className="pt-0.5 font-mono text-[0.68rem] text-text-muted">
                                          files: {result.loginFiles.join(', ')}
                                        </p>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </TableCell>

                                <TableCell className="whitespace-normal text-text-muted">
                                  <span title={account.lastUsedAt ? formatAbsolute(account.lastUsedAt) : undefined}>
                                    {lastUsed}
                                  </span>
                                </TableCell>

                                <TableCell>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {account.active ? null : (
                                      <Button
                                        variant="outline"
                                        size="xs"
                                        loading={activating}
                                        onClick={() => handleActivate(account)}
                                      >
                                        Make active
                                      </Button>
                                    )}
                                    <Button
                                      variant="secondary"
                                      size="xs"
                                      loading={testing}
                                      onClick={() => handleTest(account)}
                                    >
                                      {testing ? null : <ShieldCheck className="size-3.5" aria-hidden />}
                                      Test
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      className="text-tone-danger"
                                      disabled={deleteAccount.isPending}
                                      onClick={() => setDeletingAccount({ account, profile })}
                                    >
                                      <Trash2 className="size-3.5" aria-hidden />
                                      Remove
                                    </Button>
                                  </div>
                                </TableCell>
                              </TableRow>
                            )
                          })}
                        </TableBody>
                      </Table>
                    </TableContainer>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {providers.length > 0 ? (
          <details className="rounded-lg border border-border-subtle bg-secondary-bg">
            <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-text-primary">
              Supported credential providers
              <span className="pl-1.5 text-xs font-normal text-text-faint">
                ({providers.length})
              </span>
            </summary>
            <div className="grid gap-2 border-t border-border-subtle p-4 sm:grid-cols-2">
              {providers.map((provider) => (
                <div
                  key={provider.id}
                  className="flex flex-col gap-1.5 rounded-md bg-surface-base px-3 py-2.5 ring-1 ring-border-subtle ring-inset"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-text-primary">
                      {provider.label}
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={!dataReady || profiles.length === 0}
                      onClick={() => setAddDialog({ credentialId: provider.id })}
                    >
                      Add
                    </Button>
                  </div>
                  <p className="text-xs leading-relaxed text-text-muted">{provider.description}</p>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant="outline" size="sm">
                      {KIND_LABELS[provider.kind]}
                    </Badge>
                    {provider.harnesses.map((harness) => (
                      <Badge key={harness} variant="neutral" size="sm">
                        {harness}
                      </Badge>
                    ))}
                    {provider.loginRelay ? (
                      <Badge variant="info" size="sm">
                        Guided sign-in
                      </Badge>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </details>
        ) : providersQuery.isPending ? (
          <Skeleton className="h-12 w-full" />
        ) : null}

        {activateAccount.isError ? (
          <ErrorAlert error={activateAccount.error} title="Could not activate the account" />
        ) : null}
        {testAccount.isError ? (
          <ErrorAlert error={testAccount.error} title="Could not test the credential" />
        ) : null}
      </PageBody>

      <AddAgentCredentialDialog
        open={addDialog !== null}
        onOpenChange={(open) => {
          if (!open) setAddDialog(null)
        }}
        profiles={profiles}
        providers={providers}
        initialProfileId={addDialog?.profileId}
        initialCredentialId={addDialog?.credentialId}
      />

      <CreateAgentCredentialProfileDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        profiles={profiles}
      />

      <RenameAgentCredentialProfileDialog
        profile={renaming}
        onOpenChange={(open) => {
          if (!open) setRenaming(null)
        }}
      />

      <StartAgentLoginDialog
        open={loginDialogOpen}
        onOpenChange={setLoginDialogOpen}
        loginProviders={loginProviders}
        profiles={profiles}
        onStarted={(session) => {
          toast.success('Sign-in sandbox started. Follow the instructions below.')
          setLoginSearch(session.id)
        }}
      />

      <ConfirmDialog
        open={deletingProfile !== null}
        onOpenChange={(open) => {
          if (!open && !deleteProfile.isPending) setDeletingProfile(null)
        }}
        title={`Delete profile “${deletingProfile?.name ?? ''}”?`}
        description={
          <>
            This removes the profile and its {deletingProfile?.accounts.length ?? 0} account
            {deletingProfile?.accounts.length === 1 ? '' : 's'}. Stored secrets are deleted with
            it. Prompts that named this profile explicitly fail until they name another profile.
          </>
        }
        confirmLabel="Delete profile"
        busy={deleteProfile.isPending}
        onConfirm={() => {
          if (deletingProfile === null) return
          deleteProfile.mutate(deletingProfile.id, {
            onSuccess: () => {
              toast.success(`Deleted profile “${deletingProfile.name}”.`)
              setDeletingProfile(null)
            },
            onError: (error) => toast.error(describeError(error).title),
          })
        }}
      />

      <ConfirmDialog
        open={deletingAccount !== null}
        onOpenChange={(open) => {
          if (!open && !deleteAccount.isPending) setDeletingAccount(null)
        }}
        title={`Remove “${deletingAccount?.account.label ?? ''}”?`}
        description={
          <>
            This deletes the {deletingAccount ? providerLabel(providers, deletingAccount.account.credentialId) : ''}{' '}
            account from profile “{deletingAccount?.profile.name ?? ''}”. Its stored secret is
            erased; the next active account for this provider (if any) takes over.
          </>
        }
        confirmLabel="Remove account"
        busy={deleteAccount.isPending}
        onConfirm={() => {
          if (deletingAccount === null) return
          const target = deletingAccount
          deleteAccount.mutate(target.account.id, {
            onSuccess: () => {
              setTestResults((previous) => {
                if (!(target.account.id in previous)) return previous
                const next = { ...previous }
                delete next[target.account.id]
                return next
              })
              toast.success(`Removed ${target.account.label}.`)
              setDeletingAccount(null)
            },
            onError: (error) => toast.error(describeError(error).title),
          })
        }}
      />
    </PageShell>
  )
}
