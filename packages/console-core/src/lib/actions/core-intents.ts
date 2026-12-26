import { z } from 'zod'

import {
  ApiKeyIdParamsSchema,
  BinaryFileQuerySchema,
  CreateApiKeyBodySchema,
  CreateSnapshotBodySchema,
  CreateTemplateBodySchema,
  CreateTemplateFromSandboxBodySchema,
  CreateVolumeBodySchema,
  CreateWebhookBodySchema,
  IdempotencyKeySchema,
  MakeDirBodySchema,
  MoveFileBodySchema,
  ProcessIdParamsSchema,
  RemoveFileQuerySchema,
  ResizeSandboxBodySchema,
  RollbackBodySchema,
  SandboxIdParamsSchema,
  SandboxNetworkPolicySchema,
  ScheduleIdParamsSchema,
  SendStdinBodySchema,
  SetTemplateAliasBodySchema,
  SnapshotIdParamsSchema,
  TemplateIdParamsSchema,
  UpdateWebhookBodySchema,
  VolumeIdParamsSchema,
  WebhookDeliveryIdParamsSchema,
  WebhookIdParamsSchema,
  createRequestSchemas,
  defaultRequestSchemas,
  type ContractLimits,
  type EffectiveLimits,
} from '@corevelos/contract'

import type { TransferProgress } from '../api/client'
import { coreApi as api } from '../api/core-endpoints'
import { coreQueryKeys as queryKeys } from '../api/core-keys'
import { markCurrentUserGraduated } from '../../features/onboarding/onboarding-state'
import { basename, truncateId } from '../format'

export interface IntentContext {
  signal?: AbortSignal
  /**
   * Progress for the intents that move bytes. A transport concern rather than part
   * of the input, for the same reason `signal` is: it belongs to one invocation, not
   * to the description of the operation.
   */
  onProgress?: (progress: TransferProgress) => void
}

export interface IntentDefinition<S extends z.ZodType, R> {
  readonly name: string
  readonly input: S
  /**
   * Optional dynamic schema builder for env-bounded intents whose limits are
   * served at runtime by `GET /api/v1/limits` (e.g. 24h `maxSandboxTimeoutSeconds`).
   * `input` stays bound to `DEFAULT_LIMITS` for static typing and fallback.
   */
  readonly resolveInput?: (limits: EffectiveLimits) => z.ZodType
  /** The pending action in one line — used by the confirm dialog and the feed. */
  readonly label: (input: z.output<S>) => string
  /** Set when the effect cannot be undone, so the UI must confirm before running. */
  readonly destructive?: boolean
  readonly run: (input: z.output<S>, context: IntentContext) => Promise<R>
  /** Query key prefixes to invalidate on success. Prefixes, so unmounted views refetch. */
  readonly invalidates: (input: z.output<S>) => readonly (readonly unknown[])[]
  /** A completed create already supplies the resource; list refresh must not delay navigation. */
  readonly backgroundRefresh?: boolean
}

const dynamicSchemaCache = new WeakMap<ContractLimits, ReturnType<typeof createRequestSchemas>>()

function requestSchemasFor(limits: EffectiveLimits): ReturnType<typeof createRequestSchemas> {
  let cached = dynamicSchemaCache.get(limits)
  if (!cached) {
    cached = createRequestSchemas(limits)
    dynamicSchemaCache.set(limits, cached)
  }
  return cached
}

/** Preserves the schema and result types that a bare object literal would widen. */
function defineIntent<S extends z.ZodType, R>(
  definition: IntentDefinition<S, R>,
): IntentDefinition<S, R> {
  return definition
}

/**
 * Validated with the contract's *default* bounds, because a browser cannot read the
 * service env. A value that passes here may still be refused upstream, which is the
 * right split: the client catches typos, the server enforces policy.
 *
 * Reusing the bodies also means `timeoutMs` arrives with the contract default
 * already applied, so no intent can send a command without an explicit positive
 * timeout so the execution budget holds structurally rather than by discipline.
 */
const {
  CreateSandboxBodySchema,
  CreateScheduleBodySchema,
  ForkSandboxBodySchema,
  RefreshBodySchema,
  ResumeBodySchema,
  RunCodeBodySchema,
  RunCommandBodySchema,
  SetTimeoutBodySchema,
  UpdateScheduleBodySchema,
  WriteFileBodySchema,
} = defaultRequestSchemas

/**
 * `{ sandboxId }` merged with each request body, as one flat input object.
 *
 * Written out per intent rather than through a generic helper: a helper taking
 * `z.ZodObject` erases the shape, and the inferred input degrades to
 * `Record<string, unknown>`, which defeats the point of validating at all.
 */
const ResumeInputSchema = SandboxIdParamsSchema.extend(ResumeBodySchema.shape)
const ResizeInputSchema = z.intersection(SandboxIdParamsSchema, ResizeSandboxBodySchema)
const ExtendInputSchema = SandboxIdParamsSchema.extend(SetTimeoutBodySchema.shape)
const RefreshInputSchema = SandboxIdParamsSchema.extend(RefreshBodySchema.shape)
const ForkInputSchema = SandboxIdParamsSchema.extend(ForkSandboxBodySchema.shape)
const SnapshotInputSchema = SandboxIdParamsSchema.extend(CreateSnapshotBodySchema.shape)
const RollbackInputSchema = SandboxIdParamsSchema.extend(RollbackBodySchema.shape)
/**
 * `background` and `stdin` are dropped rather than passed through: this intent
 * resolves to a command *result*, and backgrounding changes both the status (202)
 * and the body. A caller who wants that wants a different named intent, not a flag
 * that quietly makes this one's return type a lie.
 */
const RunCommandInputSchema = SandboxIdParamsSchema.extend(RunCommandBodySchema.shape).omit({
  background: true,
  stdin: true,
})
const RunCodeInputSchema = SandboxIdParamsSchema.extend(RunCodeBodySchema.shape)
const WriteFileInputSchema = SandboxIdParamsSchema.extend(WriteFileBodySchema.shape)
const MakeDirInputSchema = SandboxIdParamsSchema.extend(MakeDirBodySchema.shape)
const MoveFileInputSchema = SandboxIdParamsSchema.extend(MoveFileBodySchema.shape)
const RemoveFileInputSchema = SandboxIdParamsSchema.extend(RemoveFileQuerySchema.shape)
/**
 * The one intent whose input is not serializable, and deliberately so: a browser
 * `File` is a handle to bytes the page never holds. The path still comes from the
 * contract's own query schema, so the absolute-path rule is the same one the route
 * enforces, and a future agent runtime can pass any `Blob` it can produce.
 */
const UploadFileInputSchema = SandboxIdParamsSchema.extend(BinaryFileQuerySchema.shape).extend({
  file: z.instanceof(Blob),
})

const SandboxOnlySchema = SandboxIdParamsSchema

/** Sandbox lists, fleet summaries/groups, and the sandbox itself all go stale after any lifecycle change. */
function sandboxCaches(sandboxId: string): readonly (readonly unknown[])[] {
  return [
    queryKeys.sandboxes.listAll,
    queryKeys.sandboxes.summary,
    queryKeys.sandboxes.groupsAll,
    queryKeys.sandboxes.detail(sandboxId),
  ]
}

const short = (sandboxId: string): string => truncateId(sandboxId)

/**
 * `background` is dropped for the mirror-image reason to `command.run`: the start
 * route forces it on. Accepting the flag would let a caller ask this intent for a
 * foreground run it cannot deliver, and the 202 body would not match what they
 * expected back.
 */
const StartCommandInputSchema = SandboxIdParamsSchema.extend(RunCommandBodySchema.shape).omit({
  background: true,
})
/** `{sandboxId, pid}` plus the stdin body, flat, same as the sandbox intents. */
const StdinInputSchema = ProcessIdParamsSchema.extend(SendStdinBodySchema.shape)

const SetNetworkPolicyInputSchema = SandboxIdParamsSchema.extend(
  SandboxNetworkPolicySchema.shape,
)

export const coreIntents = {
  'sandbox.create': defineIntent({
    name: 'sandbox.create',
    input: CreateSandboxBodySchema,
    resolveInput: (limits) => requestSchemasFor(limits).CreateSandboxBodySchema,
    label: (input) => `Create a machine from ${input.template ?? 'the default template'}`,
    run: async (input, context) => {
      const created = await api.createSandbox(input, context.signal)
      markCurrentUserGraduated()
      return created
    },
    invalidates: () => [
      queryKeys.sandboxes.listAll,
      queryKeys.sandboxes.summary,
      queryKeys.sandboxes.groupsAll,
      queryKeys.onboarding.root,
    ],
    backgroundRefresh: true,
  }),

  'sandbox.pause': defineIntent({
    name: 'sandbox.pause',
    input: SandboxOnlySchema,
    label: (input) => `Pause ${short(input.sandboxId)}`,
    run: (input, context) => api.pauseSandbox(input.sandboxId, context.signal),
    invalidates: (input) => sandboxCaches(input.sandboxId),
  }),

  /**
   * Idempotent by design: Cube resumes a paused guest on demand, so a resume that
   * arrives after an automatic one has already happened is a no-op, not an error.
   */
  'sandbox.resume': defineIntent({
    name: 'sandbox.resume',
    input: ResumeInputSchema,
    resolveInput: (limits) => SandboxIdParamsSchema.extend(requestSchemasFor(limits).ResumeBodySchema.shape),
    label: (input) => `Resume ${short(input.sandboxId)}`,
    run: ({ sandboxId, ...body }, context) => api.resumeSandbox(sandboxId, body, context.signal),
    invalidates: (input) => sandboxCaches(input.sandboxId),
  }),

  'sandbox.resize': defineIntent({
    name: 'sandbox.resize',
    input: ResizeInputSchema,
    label: (input) => {
      const targets = [
        input.cpu === undefined ? null : `${input.cpu / 1000} vCPU`,
        input.memory === undefined ? null : `${input.memory} MiB`,
      ].filter((part): part is string => part !== null)
      return `Resize ${short(input.sandboxId)} to ${targets.join(' / ')}`
    },
    run: ({ sandboxId, ...body }, context) => api.resizeSandbox(sandboxId, body, context.signal),
    invalidates: (input) => sandboxCaches(input.sandboxId),
  }),

  'sandbox.extend': defineIntent({
    name: 'sandbox.extend',
    input: ExtendInputSchema,
    resolveInput: (limits) => SandboxIdParamsSchema.extend(requestSchemasFor(limits).SetTimeoutBodySchema.shape),
    label: (input) =>
      input.timeoutSeconds === -1 ? `Set unlimited lifetime for ${short(input.sandboxId)}` :
      `Set the lifetime of ${short(input.sandboxId)} to ${input.timeoutSeconds} s from now`,
    run: ({ sandboxId, ...body }, context) => api.setTimeout(sandboxId, body, context.signal),
    invalidates: (input) => sandboxCaches(input.sandboxId),
  }),

  /**
   * Extend the lifetime that is *left*, rather than replacing it.
   *
   * A separate intent from `sandbox.extend` because they are different operations
   * with different answers: `extend` sets a lifetime measured from now, which is
   * upstream's own primitive, while this one adds to the remainder, which upstream
   * cannot express and the control plane composes. The result says whether the
   * deployment ceiling cut the request down — a keepalive that asks for an hour,
   * silently gets less and then sleeps for the hour it thinks it bought is a sandbox
   * that dies mid-job.
   */
  'sandbox.refresh': defineIntent({
    name: 'sandbox.refresh',
    input: RefreshInputSchema,
    resolveInput: (limits) => SandboxIdParamsSchema.extend(requestSchemasFor(limits).RefreshBodySchema.shape),
    label: (input) =>
      input.extendBySeconds === undefined
        ? `Reset the lifetime clock of ${short(input.sandboxId)}`
        : `Add ${input.extendBySeconds} s to what is left of ${short(input.sandboxId)}`,
    run: ({ sandboxId, ...body }, context) => api.refreshSandbox(sandboxId, body, context.signal),
    invalidates: (input) => sandboxCaches(input.sandboxId),
  }),

  /**
   * Fork: a snapshot of the running parent, then a create from that snapshot.
   *
   * Not destructive — the parent keeps running and is not touched — but not free
   * either: it produces two billable resources, the child and the snapshot the child
   * boots from, and the snapshot cannot be deleted while the child is alive. The
   * snapshot catalogue is invalidated alongside the fleet for exactly that reason:
   * the new base has to be visible somewhere an operator can find it.
   */
  'sandbox.fork': defineIntent({
    name: 'sandbox.fork',
    input: ForkInputSchema,
    resolveInput: (limits) => SandboxIdParamsSchema.extend(requestSchemasFor(limits).ForkSandboxBodySchema.shape),
    label: (input) => `Fork ${short(input.sandboxId)}`,
    run: async ({ sandboxId, ...body }, context) => {
      const forked = await api.forkSandbox(sandboxId, body, context.signal)
      markCurrentUserGraduated()
      return forked
    },
    invalidates: () => [
      queryKeys.sandboxes.listAll,
      queryKeys.sandboxes.summary,
      queryKeys.sandboxes.groupsAll,
      queryKeys.snapshots.listAll,
      queryKeys.onboarding.root,
    ],
  }),

  /**
   * Destructive and unrecoverable: the guest's disk goes with it. Only a snapshot
   * taken beforehand survives.
   */
  'sandbox.delete': defineIntent({
    name: 'sandbox.delete',
    input: SandboxOnlySchema,
    label: (input) => `Delete ${short(input.sandboxId)}`,
    destructive: true,
    run: (input, context) => api.deleteSandbox(input.sandboxId, context.signal),
    invalidates: (input) => sandboxCaches(input.sandboxId),
  }),

  'sandbox.snapshot': defineIntent({
    name: 'sandbox.snapshot',
    input: SnapshotInputSchema,
    label: (input) =>
      input.name === undefined
        ? `Snapshot ${short(input.sandboxId)}`
        : `Snapshot ${short(input.sandboxId)} as “${input.name}”`,
    run: ({ sandboxId, ...body }, context) => api.createSnapshot(sandboxId, body, context.signal),
    invalidates: () => [queryKeys.snapshots.listAll],
  }),

  /**
   * Destructive: the guest is restored in place, so everything written since the
   * snapshot is gone — including the file the operator may have open in the editor,
   * which is why every cached file and listing for this sandbox is dropped.
   */
  'sandbox.rollback': defineIntent({
    name: 'sandbox.rollback',
    input: RollbackInputSchema,
    label: (input) => `Roll ${short(input.sandboxId)} back to ${short(input.snapshotId)}`,
    destructive: true,
    run: ({ sandboxId, ...body }, context) => api.rollback(sandboxId, body, context.signal),
    invalidates: (input) => [
      queryKeys.sandboxes.codeLanguages(input.sandboxId),
      ...sandboxCaches(input.sandboxId),
      queryKeys.sandboxes.fileAll(input.sandboxId),
      queryKeys.sandboxes.directoryAll(input.sandboxId),
      queryKeys.sandboxes.metrics(input.sandboxId),
    ],
  }),

  /**
   * A command can create, move or delete anything, so the guest's cached listings
   * are dropped afterwards. That is cheaper than it looks: TanStack Query refetches
   * only the queries currently mounted, so the cost is the directories the operator
   * can actually see, not every one ever expanded.
   */
  'sandbox.runCommand': defineIntent({
    name: 'sandbox.runCommand',
    input: RunCommandInputSchema,
    resolveInput: (limits) =>
      SandboxIdParamsSchema.extend(requestSchemasFor(limits).RunCommandBodySchema.shape).omit({
        background: true,
        stdin: true,
      }),
    label: (input) => `Run \`${input.command}\` in ${short(input.sandboxId)}`,
    run: ({ sandboxId, ...body }, context) => api.runCommand(sandboxId, body, context.signal),
    invalidates: (input) => [
      queryKeys.sandboxes.directoryAll(input.sandboxId),
      queryKeys.sandboxes.fileAll(input.sandboxId),
    ],
  }),

  'sandbox.runCode': defineIntent({
    name: 'sandbox.runCode',
    input: RunCodeInputSchema,
    resolveInput: (limits) => SandboxIdParamsSchema.extend(requestSchemasFor(limits).RunCodeBodySchema.shape),
    label: (input) => `Run ${input.language} in ${short(input.sandboxId)}`,
    run: ({ sandboxId, ...body }, context) => api.runCode(sandboxId, body, context.signal),
    invalidates: (input) => [
      queryKeys.sandboxes.directoryAll(input.sandboxId),
      queryKeys.sandboxes.fileAll(input.sandboxId),
    ],
  }),

  'file.write': defineIntent({
    name: 'file.write',
    input: WriteFileInputSchema,
    resolveInput: (limits) => SandboxIdParamsSchema.extend(requestSchemasFor(limits).WriteFileBodySchema.shape),
    label: (input) => `Save ${input.path} in ${short(input.sandboxId)}`,
    run: ({ sandboxId, ...body }, context) => api.writeFile(sandboxId, body, context.signal),
    /** The file itself, and the parent listing whose size and mtime just changed. */
    invalidates: (input) => [
      queryKeys.sandboxes.file(input.sandboxId, input.path),
      queryKeys.sandboxes.directoryAll(input.sandboxId),
    ],
  }),
  /**
   * Raw bytes, straight from a drop or a picker.
   *
   * Separate from `file.write` because the two cannot be one operation: that one
   * carries its content inside a JSON string, and a JSON string cannot hold a byte
   * sequence that is not valid UTF-8. An upload also has a size worth watching, so
   * `context.onProgress` reports what the transport has actually sent.
   */
  'file.upload': defineIntent({
    name: 'file.upload',
    input: UploadFileInputSchema,
    label: (input) => `Upload ${basename(input.path)} to ${short(input.sandboxId)}`,
    run: ({ sandboxId, path, file }, context) =>
      api.uploadFile(sandboxId, path, file, {
        signal: context.signal,
        onProgress: context.onProgress,
      }),
    /** The bytes at that path, and the listing whose size and mtime just changed. */
    invalidates: (input) => [
      queryKeys.sandboxes.file(input.sandboxId, input.path),
      queryKeys.sandboxes.directoryAll(input.sandboxId),
      queryKeys.sandboxes.fileInfoAll(input.sandboxId),
    ],
  }),

  /**
   * Answers `created: false` when the directory was already there, and that is a
   * success: `mkdir -p` semantics are what a file tree wants, because the operator's
   * intent is "let this path exist", not "let me be the one who made it".
   */
  'directory.create': defineIntent({
    name: 'directory.create',
    input: MakeDirInputSchema,
    label: (input) => `Create ${input.path} in ${short(input.sandboxId)}`,
    run: ({ sandboxId, ...body }, context) => api.makeDirectory(sandboxId, body, context.signal),
    invalidates: (input) => [queryKeys.sandboxes.directoryAll(input.sandboxId)],
  }),

  /**
   * Rename and move are the same route and the same intent: a rename is a move within
   * one directory, and splitting them would give one operation two names and force
   * every caller to decide which it is performing.
   *
   * Every listing of the sandbox is dropped rather than just the two directories
   * involved, because the cached file and its stat follow a path that no longer holds
   * them, and an ancestor's view of the subtree changed too.
   */
  'file.move': defineIntent({
    name: 'file.move',
    input: MoveFileInputSchema,
    label: (input) => `Move ${input.from} to ${input.to}`,
    run: ({ sandboxId, ...body }, context) => api.moveFile(sandboxId, body, context.signal),
    invalidates: (input) => [
      queryKeys.sandboxes.directoryAll(input.sandboxId),
      queryKeys.sandboxes.file(input.sandboxId, input.from),
      queryKeys.sandboxes.fileInfoAll(input.sandboxId),
    ],
  }),

  /**
   * Destructive, and the route takes a directory with everything under it, so the
   * confirm step has to name what is going rather than ask a generic question.
   */
  'file.remove': defineIntent({
    name: 'file.remove',
    input: RemoveFileInputSchema,
    label: (input) => `Delete ${input.path} in ${short(input.sandboxId)}`,
    destructive: true,
    run: (input, context) => api.removeFile(input.sandboxId, input.path, context.signal),
    invalidates: (input) => [
      queryKeys.sandboxes.directoryAll(input.sandboxId),
      queryKeys.sandboxes.file(input.sandboxId, input.path),
      queryKeys.sandboxes.fileInfoAll(input.sandboxId),
    ],
  }),

  /**
   * Reclaiming a snapshot, which is the only way host storage comes back: every
   * snapshot leaves a copy-on-write artifact behind it. Ownership is enforced with a
   * 404 rather than a 403, so a caller cannot tell "not yours" from "not there" - and
   * neither can the console, which says so instead of guessing.
   */
  'snapshot.delete': defineIntent({
    name: 'snapshot.delete',
    input: SnapshotIdParamsSchema,
    label: (input) => `Reclaim snapshot ${short(input.snapshotId)}`,
    destructive: true,
    run: (input, context) => api.deleteSnapshot(input.snapshotId, context.signal),
    invalidates: () => [queryKeys.snapshots.listAll],
  }),

  // ── Templates ──────────────────────────────────────────────────────────
  /**
   * Answers with a build job, not a template: the id exists immediately and the
   * document behind it does not, so the catalogue is invalidated and the caller
   * watches the build.
   */
  'template.capture': defineIntent({
    name: 'template.capture',
    input: z.object({ body: CreateTemplateFromSandboxBodySchema, idempotencyKey: IdempotencyKeySchema }),
    label: (input) => `Capture build machine ${short(input.body.sandboxId)}`,
    run: (input, context) => api.captureTemplate(input.body, input.idempotencyKey, context.signal),
    invalidates: () => [queryKeys.templates.listAll],
  }),
  'template.create': defineIntent({
    name: 'template.create',
    input: CreateTemplateBodySchema,
    label: (input) => `Build a template from ${input.image}`,
    run: (input, context) => api.createTemplate(input, context.signal),
    invalidates: () => [queryKeys.templates.listAll],
  }),

  /**
   * Rebuilds from the *same* spec: upstream ignores a body here, so there is nothing
   * to send and nothing to let the caller change. A new build id comes back, which is
   * why every build key of this template is dropped along with the catalogue.
   */
  'template.rebuild': defineIntent({
    name: 'template.rebuild',
    input: TemplateIdParamsSchema,
    label: (input) => `Rebuild ${short(input.templateId)}`,
    run: (input, context) => api.rebuildTemplate(input.templateId, context.signal),
    invalidates: (input) => [
      queryKeys.templates.listAll,
      queryKeys.templates.detail(input.templateId),
      queryKeys.templates.buildAll(input.templateId),
    ],
  }),

  /** An empty alias clears it, which the contract allows and the label says out loud. */
  'template.alias': defineIntent({
    name: 'template.alias',
    input: TemplateIdParamsSchema.extend(SetTemplateAliasBodySchema.shape),
    label: (input) =>
      input.alias === ''
        ? `Clear the alias on ${short(input.templateId)}`
        : `Point ${input.alias} at ${short(input.templateId)}`,
    run: ({ templateId, ...body }, context) => api.setTemplateAlias(templateId, body, context.signal),
    invalidates: (input) => [
      queryKeys.templates.listAll,
      queryKeys.templates.detail(input.templateId),
    ],
  }),

  /**
   * Destructive, and the one delete whose refusal is useful: a 409 names the sandbox
   * still built on this template, so the confirm step says the sandboxes have to go
   * first rather than reporting a conflict.
   */
  'template.delete': defineIntent({
    name: 'template.delete',
    input: TemplateIdParamsSchema,
    label: (input) => `Delete template ${short(input.templateId)}`,
    destructive: true,
    run: (input, context) => api.deleteTemplate(input.templateId, context.signal),
    invalidates: (input) => [
      queryKeys.templates.listAll,
      queryKeys.templates.detail(input.templateId),
    ],
  }),

  // ── Processes ───────────────────────────────────────────────────────────────
  /**
   * Start a command and leave it running.
   *
   * Detached is the whole point, so nothing here waits for an exit: the result is a
   * pid, and the processes panel polls the guest for what happened to it.
   */
  'command.start': defineIntent({
    name: 'command.start',
    input: StartCommandInputSchema,
    resolveInput: (limits) =>
      SandboxIdParamsSchema.extend(requestSchemasFor(limits).RunCommandBodySchema.shape).omit({
        background: true,
      }),
    label: (input) => `Start ${input.command}`,
    run: (input, context) => {
      const { sandboxId, ...body } = input
      return api.startCommand(sandboxId, body, context.signal)
    },
    invalidates: (input) => [queryKeys.sandboxes.processes(input.sandboxId)],
  }),
  /**
   * Write to a running process's stdin.
   *
   * Invalidates the *output*, not the process list: what a write changes is what the
   * process prints back, and the row itself is unaffected until it exits.
   */
  'process.stdin': defineIntent({
    name: 'process.stdin',
    input: StdinInputSchema,
    label: (input) => (input.eof ? `Close stdin of pid ${input.pid}` : `Write to pid ${input.pid}`),
    run: (input, context) =>
      api.sendStdin(input.sandboxId, input.pid, { data: input.data, eof: input.eof }, context.signal),
    invalidates: (input) => [queryKeys.sandboxes.processOutput(input.sandboxId, input.pid)],
  }),
  /**
   * SIGKILL a process in the guest.
   *
   * Destructive: there is no graceful signal on this route and no way to start the
   * killed process again from here, since the console did not necessarily know how it
   * was started. Retained output survives, which is why the panel keeps showing it.
   */
  'process.kill': defineIntent({
    name: 'process.kill',
    input: ProcessIdParamsSchema,
    label: (input) => `Kill pid ${input.pid}`,
    destructive: true,
    run: (input, context) => api.killProcess(input.sandboxId, input.pid, context.signal),
    invalidates: (input) => [
      queryKeys.sandboxes.processes(input.sandboxId),
      queryKeys.sandboxes.processOutput(input.sandboxId, input.pid),
    ],
  }),

  // ── Volumes ─────────────────────────────────────────────────────────────────
  /**
   * Create a persistent volume.
   *
   * Name and id are one namespace upstream, so this is not idempotent in the way it
   * looks: sending a name that exists is a conflict, not a second volume.
   */
  'volume.create': defineIntent({
    name: 'volume.create',
    input: CreateVolumeBodySchema,
    label: (input) => (input.name === undefined ? 'Create volume' : `Create volume ${input.name}`),
    run: (input, context) => api.createVolume(input, context.signal),
    invalidates: () => [queryKeys.volumes.listAll],
  }),
  /**
   * Delete a volume and everything on it.
   *
   * The most destructive operation in the console: a sandbox is disposable by design
   * and a snapshot is a copy, but a volume is where work was kept on purpose, and
   * nothing here can bring it back. Upstream refuses while a sandbox mounts it, which
   * the console pre-empts by naming those sandboxes instead of surfacing the refusal.
   */
  'volume.delete': defineIntent({
    name: 'volume.delete',
    input: VolumeIdParamsSchema,
    label: (input) => `Delete volume ${input.volumeId}`,
    destructive: true,
    run: (input, context) => api.deleteVolume(input.volumeId, context.signal),
    invalidates: (input) => [
      queryKeys.volumes.listAll,
      queryKeys.volumes.detail(input.volumeId),
    ],
  }),

  // ── API keys ─────────────────────────────────────────────────────────────
  /**
   * Mint a machine credential.
   *
   * The result carries the complete token, and the caller gets exactly one look
   * at it — which is why nothing between here and the dialog that displays it may
   * persist or re-emit it. The activity feed entry records the *name*, never the
   * secret: `executeIntent` logs only this label.
   */
  'key.create': defineIntent({
    name: 'key.create',
    input: CreateApiKeyBodySchema,
    label: (input) => `Mint API key “${input.name}”`,
    run: (input, context) => api.createApiKey(input, context.signal),
    invalidates: () => [queryKeys.keys.listAll],
  }),
  'key.revoke': defineIntent({
    name: 'key.revoke',
    input: ApiKeyIdParamsSchema,
    label: (input) => `Revoke API key ${input.keyId}`,
    destructive: true,
    run: (input, context) => api.revokeApiKey(input.keyId, context.signal),
    invalidates: () => [queryKeys.keys.listAll],
  }),

  // ── Webhooks ───────────────────────────────────────────────────────────────
  /**
   * Register a lifecycle-event endpoint.
   *
   * The result carries the signing secret, and the caller gets exactly one look
   * at it — the same discipline as `key.create`. The activity feed records the
   * URL, never the secret.
   */
  'webhook.create': defineIntent({
    name: 'webhook.create',
    input: CreateWebhookBodySchema,
    label: (input) => `Register webhook ${input.url}`,
    run: (input, context) => api.createWebhook(input, context.signal),
    invalidates: () => [queryKeys.webhooks.listAll],
  }),
  /**
   * Change a registration's URL, subscription or label. Applies to future events
   * only — deliveries already queued keep the payload and URL they were queued
   * with, so nothing about the past is rewritten.
   */
  'webhook.update': defineIntent({
    name: 'webhook.update',
    input: z.intersection(WebhookIdParamsSchema, UpdateWebhookBodySchema),
    label: (input) => `Update webhook ${input.webhookId}`,
    run: (input, context) =>
      api.updateWebhook(
        input.webhookId,
        {
          ...(input.url === undefined ? {} : { url: input.url }),
          ...(input.events === undefined ? {} : { events: input.events }),
          ...(input.description === undefined ? {} : { description: input.description }),
        },
        context.signal,
      ),
    invalidates: () => [queryKeys.webhooks.listAll],
  }),
  /**
   * Mint a fresh signing secret. The old one stops signing immediately, so a
   * receiver still verifying against it starts rejecting — which is the point,
   * and what the confirm text must say.
   */
  'webhook.rotate': defineIntent({
    name: 'webhook.rotate',
    input: WebhookIdParamsSchema,
    label: (input) => `Rotate webhook ${input.webhookId} signing secret`,
    run: (input, context) => api.rotateWebhookSecret(input.webhookId, context.signal),
    invalidates: () => [queryKeys.webhooks.listAll],
  }),
  /**
   * Delete a registration and its delivery history. Destructive twice over: the
   * endpoint stops hearing events, and the record of what it heard is gone —
   * there is no audit trail elsewhere.
   */
  'webhook.delete': defineIntent({
    name: 'webhook.delete',
    input: WebhookIdParamsSchema,
    label: (input) => `Delete webhook ${input.webhookId}`,
    destructive: true,
    run: (input, context) => api.deleteWebhook(input.webhookId, context.signal),
    invalidates: (input) => [
      queryKeys.webhooks.listAll,
      queryKeys.webhooks.deliveries(input.webhookId),
    ],
  }),
  /**
   * Queue a fresh delivery of a past event's exact payload bytes. A new row, so
   * the original's attempt history is never rewritten — and the useful repair
   * when a receiver was down and the retry schedule gave up.
   */
  'webhook.redeliver': defineIntent({
    name: 'webhook.redeliver',
    input: WebhookDeliveryIdParamsSchema,
    label: (input) => `Redeliver ${input.deliveryId} to webhook ${input.webhookId}`,
    run: (input, context) => api.redeliverWebhook(input.webhookId, input.deliveryId, context.signal),
    invalidates: (input) => [queryKeys.webhooks.deliveries(input.webhookId)],
  }),

  // ── Schedules ──────────────────────────────────────────────────────────────
  /**
   * Register a cron-driven create. The stored body is the contract's own
   * create schema, so what a schedule fires is exactly what the create dialog
   * would have booted — same defaults, same gates, billed to this credential.
   */
  'schedule.create': defineIntent({
    name: 'schedule.create',
    input: CreateScheduleBodySchema,
    resolveInput: (limits) => requestSchemasFor(limits).CreateScheduleBodySchema,
    label: (input) => `Schedule a machine (${input.cron})`,
    run: (input, context) => api.createSchedule(input, context.signal),
    invalidates: () => [queryKeys.schedules.listAll],
  }),
  /**
   * Rename, reschedule, enable or disable. A new cron is validated like a new
   * schedule's; re-enabling schedules from that moment, never the backlog —
   * which is why the confirm text for re-enabling says "from now on".
   */
  'schedule.update': defineIntent({
    name: 'schedule.update',
    input: z.intersection(ScheduleIdParamsSchema, UpdateScheduleBodySchema),
    resolveInput: (limits) => z.intersection(ScheduleIdParamsSchema, requestSchemasFor(limits).UpdateScheduleBodySchema),
    label: (input) => `Update schedule ${input.scheduleId}`,
    run: (input, context) =>
      api.updateSchedule(
        input.scheduleId,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.cron === undefined ? {} : { cron: input.cron }),
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
        },
        context.signal,
      ),
    invalidates: () => [queryKeys.schedules.listAll],
  }),
  /**
   * Delete a schedule. Destructive for the schedule only: sandboxes past fires
   * created are ordinary sandboxes and keep running — the row's last-run
   * sandboxId in the activity feed is the trail for finding them.
   */
  'schedule.delete': defineIntent({
    name: 'schedule.delete',
    input: ScheduleIdParamsSchema,
    label: (input) => `Delete schedule ${input.scheduleId}`,
    destructive: true,
    run: (input, context) => api.deleteSchedule(input.scheduleId, context.signal),
    invalidates: () => [queryKeys.schedules.listAll],
  }),
  /**
   * Replace a sandbox's egress policy.
   *
   * Destructive because the route is a `PUT` of the whole document: a rule that is not
   * in this call is a rule the boundary stops enforcing, and there is no read to
   * compare against afterwards. Invalidating the network key is a formality — the
   * response *is* the new state — but it keeps the one reader honest.
   */
  'network.setPolicy': defineIntent({
    name: 'network.setPolicy',
    input: SetNetworkPolicyInputSchema,
    label: (input) => `Replace egress policy for ${input.sandboxId}`,
    destructive: true,
    run: ({ sandboxId, ...policy }, context) =>
      api.setNetworkPolicy(sandboxId, policy, context.signal),
    invalidates: (input) => [queryKeys.sandboxes.network(input.sandboxId)],
  }),
} as const

export { defineIntent }
export const intents = coreIntents
export type CoreIntentName = keyof typeof coreIntents
export type CoreIntentInput<N extends CoreIntentName> = z.input<(typeof coreIntents)[N]['input']>
export type CoreIntentResult<N extends CoreIntentName> = Awaited<ReturnType<(typeof coreIntents)[N]['run']>>
export type IntentName = CoreIntentName
export type IntentInput<N extends CoreIntentName> = CoreIntentInput<N>
export type IntentResult<N extends CoreIntentName> = CoreIntentResult<N>
export const coreIntentNames = Object.keys(coreIntents) as readonly CoreIntentName[]
