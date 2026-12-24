import { z } from 'zod'

export const SnapshotModeSchema = z.enum(['full', 'fs-only'])
// CubeS3lvol / backend "s3" was removed upstream in CubeSandbox v0.9.1; only
// the supported CoW backends remain selectable.
export const StorageBackendSchema = z.enum(['xfs', 'jfs', 'cubestor'])
/** Stored/response form: legacy rows may still report s3 when an operator confirms old data cleanup. */
export const StoredStorageBackendSchema = z.enum(['xfs', 'jfs', 'cubestor', 's3'])
/** Free-form snapshot/rollback/list backend input; rejects the removed s3 backend. */
export const SnapshotBackendInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(value => value.toLowerCase() !== 's3', {
    message: 'CubeS3lvol (backend "s3") was removed in CubeSandbox v0.9.1; use "cubestor", "jfs", or "xfs".',
  })
export const RestartPolicySchema = z.enum(['Never', 'OnFailure', 'Always'])
const timing = z.number().int().min(0).max(2147483647).optional()
export const RestartBackoffSchema = z.strictObject({
  initialIntervalSecond: timing, maxIntervalSecond: timing, stableDurationSecond: timing,
  maxRestarts: timing, multiplier: z.number().nonnegative().optional(), jitter: z.number().min(0).max(1).optional(),
})
const port = z.number().int().min(1).max(65535)
export const LivenessProbeSchema = z.strictObject({
  httpGet: z.strictObject({ path: z.string().regex(/^(?:$|\/(?!\/)[^\r\n]*)$/).optional(), port }).optional(),
  tcpSocket: z.strictObject({ port }).optional(),
  initialDelaySecond: timing, periodSecond: timing, probeTimeoutSecond: timing, failureThreshold: timing,
}).refine(value => Number(value.httpGet !== undefined) + Number(value.tcpSocket !== undefined) === 1,
  { message: 'Exactly one of httpGet and tcpSocket is required' })
export const RestartStatusSchema = z.object({
  restartPolicy: RestartPolicySchema, restartState: z.string(), restartCount: z.number().int().nonnegative(),
  lastExitCode: z.number().int().optional(), lastExitReason: z.string().optional(), lastFinishedAt: z.string().optional(),
  lastRestartAt: z.string().optional(), lastSuccessfulRestartAt: z.string().optional(),
  lastFailedRestartAt: z.string().optional(), nextRestartAt: z.string().optional(),
})
const limit = z.number().int().positive().max(4294967295).optional()
const network = z.strictObject({ bandwidthMbps: limit, packetsPerSecond: limit })
  .refine(value => Object.values(value).some(item => item !== undefined), { message: 'At least one network ceiling is required' })
const blockIo = z.strictObject({ throughputMiBps: limit, iops: limit })
  .refine(value => Object.values(value).some(item => item !== undefined), { message: 'At least one block I/O ceiling is required' })
export const TemplateQosSchema = z.strictObject({ network: network.optional(), blockIo: blockIo.optional() })
  .refine(value => value.network !== undefined || value.blockIo !== undefined, { message: 'At least one QoS section is required' })
export const TemplateLifecycleExecSchema = z.strictObject({
  command: z.array(z.string().min(1).max(1024)).min(1).max(64).describe('Executable and arguments. No shell is added implicitly.'),
})
export const TemplateLifecycleHookSchema = z.strictObject({
  exec: TemplateLifecycleExecSchema,
})
export const TemplateLifecycleSchema = z.strictObject({
  postStart: TemplateLifecycleHookSchema.optional().describe('Runs before a newly created sandbox becomes ready (10s shared hook budget).'),
  preStop: TemplateLifecycleHookSchema.optional().describe('Runs during graceful deletion (up to 5s shared with shutdown).'),
}).refine(value => value.postStart !== undefined || value.preStop !== undefined, { message: 'At least one lifecycle hook is required' })
export type SnapshotMode = z.infer<typeof SnapshotModeSchema>
export type StorageBackend = z.infer<typeof StorageBackendSchema>
export type RestartPolicy = z.infer<typeof RestartPolicySchema>
export type RestartBackoff = z.infer<typeof RestartBackoffSchema>
export type LivenessProbe = z.infer<typeof LivenessProbeSchema>
export type RestartStatus = z.infer<typeof RestartStatusSchema>
export type TemplateQos = z.infer<typeof TemplateQosSchema>
export type TemplateLifecycleExec = z.infer<typeof TemplateLifecycleExecSchema>
export type TemplateLifecycleHook = z.infer<typeof TemplateLifecycleHookSchema>
export type TemplateLifecycle = z.infer<typeof TemplateLifecycleSchema>
