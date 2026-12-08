import { Eye, EyeOff, KeyRound, Lock, ShieldCheck } from 'lucide-react'
import { useRef, useState, type FormEvent } from 'react'

import { BrandLockup } from '@corevelos/console-core/components/brand-mark'
import { Alert } from '@corevelos/console-core/components/ui/alert'
import { Button } from '@corevelos/console-core/components/ui/button'
import { Input } from '@corevelos/console-core/components/ui/input'
import { describeError } from '@corevelos/console-core/lib/api/errors'
import { useLocalAuthStore } from '@/lib/local-auth'

export interface LocalAuthScreenProps {
  mode: 'local' | 'api-key' | 'none'
  needsSetup: boolean
  notice?: string | null
  onSetup: (email: string, password: string) => Promise<void>
  onLogin: (email: string, password: string) => Promise<void>
  onApiKeyLogin: (apiKey: string) => Promise<void>
}

export function LocalAuthView({
  mode,
  needsSetup,
  notice,
  onSetup,
  onLogin,
  onApiKeyLogin,
}: LocalAuthScreenProps) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string; apiKey?: string }>({})

  const emailRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const apiKeyRef = useRef<HTMLInputElement>(null)

  const handleCredentialsSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSubmitError(null)
    const nextErrors: { email?: string; password?: string } = {}
    const trimmedEmail = email.trim()
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      nextErrors.email = 'Error: Enter an email address in the format you@example.com.'
    }
    if (needsSetup ? password.length < 10 : password.length === 0) {
      nextErrors.password = needsSetup
        ? 'Error: Password must be at least 10 characters long.'
        : 'Error: Enter your password.'
    }
    setFieldErrors(nextErrors)
    if (nextErrors.email) {
      emailRef.current?.focus()
      return
    }
    if (nextErrors.password) {
      passwordRef.current?.focus()
      return
    }

    setBusy(true)
    try {
      if (needsSetup) {
        await onSetup(trimmedEmail, password)
      } else {
        await onLogin(trimmedEmail, password)
      }
    } catch (error) {
      const desc = describeError(error)
      setSubmitError(desc.hint ?? desc.title)
    } finally {
      setBusy(false)
    }
  }

  const handleApiKeySubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSubmitError(null)
    const trimmed = apiKey.trim()
    if (!trimmed.startsWith('cv_')) {
      setFieldErrors({ apiKey: 'Error: Enter a valid Corevelos API key starting with cv_.' })
      apiKeyRef.current?.focus()
      return
    }
    setFieldErrors({})
    setBusy(true)
    try {
      await onApiKeyLogin(trimmed)
    } catch (error) {
      const desc = describeError(error)
      setSubmitError(desc.hint ?? desc.title)
    } finally {
      setBusy(false)
    }
  }

  const heading =
    mode === 'api-key'
      ? 'Sign in with API key'
      : needsSetup
        ? 'Create local admin account'
        : 'Sign in to Corevelos'

  const subtitle =
    mode === 'api-key'
      ? 'Paste your self-hosted Corevelos API key to open the operator console.'
      : needsSetup
        ? 'First-time setup for your self-hosted Corevelos control plane. Stored locally in PostgreSQL.'
        : 'Sign in with your self-hosted Corevelos administrator credentials.'

  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-surface-base px-4 py-10">
      <div className="w-full max-w-md rounded-xl border border-border-default bg-surface-raised p-6 shadow-sm sm:p-8">
        <div className="mb-6 flex flex-col gap-3">
          <BrandLockup />
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-text-primary">{heading}</h1>
            <p className="mt-1 text-sm text-text-muted">{subtitle}</p>
          </div>
        </div>

        {notice ? (
          <Alert variant="info" title="Session notice" className="mb-4">
            {notice}
          </Alert>
        ) : null}

        {submitError ? (
          <Alert variant="danger" title="Authentication failed" className="mb-4">
            {submitError}
          </Alert>
        ) : null}

        {mode === 'api-key' ? (
          <form onSubmit={handleApiKeySubmit} noValidate className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="oss-api-key" className="text-xs font-medium text-text-secondary">
                Corevelos API key
              </label>
              <span id="oss-api-key-hint" className="text-xs text-text-faint">
                Found in your startup logs or data/bootstrap-api-key.txt (starts with cv_).
              </span>
              <div className="relative">
                <Input
                  ref={apiKeyRef}
                  id="oss-api-key"
                  name="apiKey"
                  type={showSecret ? 'text' : 'password'}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value)
                    if (fieldErrors.apiKey) setFieldErrors({})
                  }}
                  placeholder="cv_…"
                  autoComplete="current-password"
                  spellCheck={false}
                  enterKeyHint="done"
                  required
                  aria-invalid={fieldErrors.apiKey ? 'true' : 'false'}
                  aria-describedby={fieldErrors.apiKey ? 'oss-api-key-hint oss-api-key-error' : 'oss-api-key-hint'}
                  className="pr-10 font-mono"
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((v) => !v)}
                  aria-label={showSecret ? 'Hide API key' : 'Show API key'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
                >
                  {showSecret ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
                </button>
              </div>
              {fieldErrors.apiKey ? (
                <p id="oss-api-key-error" className="text-xs text-danger-500">
                  {fieldErrors.apiKey}
                </p>
              ) : null}
            </div>

            <Button type="submit" variant="primary" loading={busy} className="w-full">
              <KeyRound className="size-4" aria-hidden />
              Sign in with API key
            </Button>
          </form>
        ) : (
          <form onSubmit={handleCredentialsSubmit} noValidate className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="oss-email" className="text-xs font-medium text-text-secondary">
                Email address
              </label>
              <span id="oss-email-hint" className="text-xs text-text-faint">
                Format: admin@example.com
              </span>
              <Input
                ref={emailRef}
                id="oss-email"
                name="email"
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value)
                  if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }))
                }}
                placeholder="admin@localhost.local"
                autoComplete="username"
                spellCheck={false}
                enterKeyHint="next"
                required
                aria-invalid={fieldErrors.email ? 'true' : 'false'}
                aria-describedby={fieldErrors.email ? 'oss-email-hint oss-email-error' : 'oss-email-hint'}
              />
              {fieldErrors.email ? (
                <p id="oss-email-error" className="text-xs text-danger-500">
                  {fieldErrors.email}
                </p>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="oss-password" className="text-xs font-medium text-text-secondary">
                {needsSetup ? 'New password' : 'Password'}
              </label>
              {needsSetup ? (
                <span id="oss-password-hint" className="text-xs text-text-faint">
                  Use at least 10 characters. Password managers and pasting are supported.
                </span>
              ) : null}
              <div className="relative">
                <Input
                  ref={passwordRef}
                  id="oss-password"
                  name="password"
                  type={showSecret ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value)
                    if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }))
                  }}
                  autoComplete={needsSetup ? 'new-password' : 'current-password'}
                  minLength={needsSetup ? 10 : undefined}
                  enterKeyHint="done"
                  required
                  aria-invalid={fieldErrors.password ? 'true' : 'false'}
                  aria-describedby={
                    [needsSetup ? 'oss-password-hint' : '', fieldErrors.password ? 'oss-password-error' : '']
                      .filter(Boolean)
                      .join(' ') || undefined
                  }
                  className="pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((v) => !v)}
                  aria-label={showSecret ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-primary"
                >
                  {showSecret ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
                </button>
              </div>
              {fieldErrors.password ? (
                <p id="oss-password-error" className="text-xs text-danger-500">
                  {fieldErrors.password}
                </p>
              ) : null}
            </div>

            <Button type="submit" variant="primary" loading={busy} className="mt-1 w-full">
              {needsSetup ? (
                <>
                  <ShieldCheck className="size-4" aria-hidden />
                  Create admin account
                </>
              ) : (
                <>
                  <Lock className="size-4" aria-hidden />
                  Sign in
                </>
              )}
            </Button>
          </form>
        )}
      </div>
    </main>
  )
}

export function LocalAuthScreen() {
  const mode = useLocalAuthStore((s) => s.mode)
  const needsSetup = useLocalAuthStore((s) => s.needsSetup)
  const notice = useLocalAuthStore((s) => s.notice)
  const setup = useLocalAuthStore((s) => s.setup)
  const login = useLocalAuthStore((s) => s.login)
  const loginWithApiKey = useLocalAuthStore((s) => s.loginWithApiKey)

  return (
    <LocalAuthView
      mode={mode}
      needsSetup={needsSetup}
      notice={notice}
      onSetup={setup}
      onLogin={login}
      onApiKeyLogin={loginWithApiKey}
    />
  )
}
