import { z } from 'zod'

import { IsoTimestampSchema } from './primitives.js'

/**
 * Durable, monotonic onboarding graduation state for the signed-in user.
 *
 * Once `graduated` is `true` — because the user has ever created a VM, created
 * or deployed an application, or explicitly dismissed Quickstart — `/machines`
 * never automatically replaces the fleet inventory with Quickstart again.
 * Explicit `?quickstart=true` navigation remains available on demand.
 */
export const OnboardingStateSchema = z.object({
  /** True when automatic Quickstart is permanently disabled for this user. */
  graduated: z.boolean(),
  /** True when the active workspace already has active hosted applications. */
  workspaceHasApps: z.boolean(),
  /** ISO-8601 timestamp of the user's first created or forked VM, if any. */
  firstVmAt: IsoTimestampSchema.nullable(),
  /** ISO-8601 timestamp of the user's first created or deployed app, if any. */
  firstAppAt: IsoTimestampSchema.nullable(),
  /** ISO-8601 timestamp when the user explicitly dismissed Quickstart, if any. */
  quickstartDismissedAt: IsoTimestampSchema.nullable(),
})

export type OnboardingState = z.infer<typeof OnboardingStateSchema>
