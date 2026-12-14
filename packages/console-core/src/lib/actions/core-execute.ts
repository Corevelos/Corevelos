import { DEFAULT_LIMITS, type EffectiveLimits } from '@corevelos/contract'
import type { QueryClient } from '@tanstack/react-query'
import type { z } from 'zod'

import type { TransferProgress } from '../api/client'
import { coreQueryKeys } from '../api/core-keys'
import { ApiError, describeError, errorCodeLabel } from '../api/errors'
import { activity } from '../activity'

import {
  coreIntents,
  type CoreIntentInput,
  type CoreIntentName,
  type CoreIntentResult,
  type IntentDefinition,
} from './core-intents'

export interface ExecuteOptions {
  signal?: AbortSignal
  onProgress?: (progress: TransferProgress) => void
  silent?: boolean
}

function sandboxIdOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const value = (input as { sandboxId?: unknown }).sandboxId
  return typeof value === 'string' ? value : undefined
}

function toFeedError(cause: unknown): { code: string; message: string } {
  const { title } = describeError(cause)
  return { code: errorCodeLabel(cause) ?? 'error', message: title }
}

const runtimeRegistry: Record<string, IntentDefinition<z.ZodType, unknown>> = {
  ...(coreIntents as unknown as Record<string, IntentDefinition<z.ZodType, unknown>>),
}

/** Allows an app shell (such as Cloud) to register additional or overridden intents into the shared executor. */
export function registerRuntimeIntents(
  extra: Record<string, IntentDefinition<z.ZodType, unknown>>,
): void {
  Object.assign(runtimeRegistry, extra)
}

export function getRegisteredIntent(name: string): IntentDefinition<z.ZodType, unknown> {
  const def = runtimeRegistry[name]
  if (def === undefined) {
    throw new ApiError({
      status: 0,
      code: 'unknown_intent',
      message: `Unknown console action "${name}".`,
    })
  }
  return def
}

export async function executeRegisteredIntent<R = unknown>(
  queryClient: QueryClient,
  name: string,
  input: unknown,
  options: ExecuteOptions = {},
): Promise<R> {
  const definition = getRegisteredIntent(name)
  const limits = queryClient.getQueryData<EffectiveLimits>(coreQueryKeys.limits) ?? DEFAULT_LIMITS
  const schema = definition.resolveInput ? definition.resolveInput(limits) : definition.input

  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    throw new ApiError({
      status: 0,
      code: 'validation_failed',
      message: `Input for ${name} is not valid.`,
      details: parsed.error.issues,
    })
  }
  const validated: unknown = parsed.data

  const eventId = options.silent
    ? null
    : activity.begin({
        intent: definition.name,
        label: definition.label(validated),
        sandboxId: sandboxIdOf(validated),
      })

  try {
    const result = (await definition.run(validated, {
      signal: options.signal,
      onProgress: options.onProgress,
    })) as R

    const refresh = Promise.all(
      definition
        .invalidates(validated)
        .map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    )
    if (definition.backgroundRefresh) {
      void refresh.catch(() => {})
    } else await refresh

    if (eventId !== null) activity.settle(eventId, { status: 'succeeded' })
    return result
  } catch (cause) {
    if (eventId !== null) {
      activity.settle(eventId, { status: 'failed', error: toFeedError(cause) })
    }
    throw cause
  }
}

export function executeCoreIntent<N extends CoreIntentName>(
  queryClient: QueryClient,
  name: N,
  input: CoreIntentInput<N>,
  options: ExecuteOptions = {},
): Promise<CoreIntentResult<N>> {
  return executeRegisteredIntent<CoreIntentResult<N>>(queryClient, name, input, options)
}

export function isRegisteredIntentDestructive(name: string): boolean {
  return getRegisteredIntent(name).destructive === true
}

export function describeRegisteredIntent(name: string, input: unknown, limits?: EffectiveLimits): string {
  const definition = getRegisteredIntent(name)
  const schema = definition.resolveInput ? definition.resolveInput(limits ?? DEFAULT_LIMITS) : definition.input
  const parsed = schema.safeParse(input)
  return parsed.success ? definition.label(parsed.data) : definition.name
}
