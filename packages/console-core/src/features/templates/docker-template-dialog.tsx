import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ConsoleLink } from '../../runtime/console-link'
import { z } from 'zod'
import { DOCKER_TEMPLATE_INPUT_ROOT, PrepareDockerTemplateBodySchema, TemplateBuildJobSchema, type TemplateBuildJob, type PrepareDockerTemplateBody } from '@corevelos/contract'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Button } from '../../components/ui/button'
import { Alert } from '../../components/ui/alert'
import { Input } from '../../components/ui/input'
import { Field } from '../../components/ui/field'
import { useActiveProject, useCurrentWorkspaceId } from '../workspace/workspace-state'
import { useTemplateBuildCapabilities, useTemplates } from '../../lib/api/core-hooks'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError, isApiError, isNotFound } from '../../lib/api/errors'
import { dockerContextFiles, dockerInputManifest, type DockerInputFile } from '../../lib/docker-template-inputs'

const RecoverySchema = z.object({
  buildId: z.uuid(), createKey: z.uuid(), captureKey: z.uuid(), name: z.string(),
  sandboxId: z.string().optional(), manifest: PrepareDockerTemplateBodySchema.optional(),
  templateId: z.string().optional(), timeoutSeconds: z.number().int().positive().optional(),
  stage: z.enum(['uploading', 'building', 'prepared', 'capturing', 'complete']), job: TemplateBuildJobSchema.optional(),
})
type Recovery = z.infer<typeof RecoverySchema>
function readRecovery(key: string): Recovery | null {
  try { const parsed = RecoverySchema.safeParse(JSON.parse(localStorage.getItem(key) ?? 'null')); return parsed.success ? parsed.data : null } catch { return null }
}

export function DockerTemplateDialog({ open, onOpenChange, onStarted, onCaptureInstead }: {
  open: boolean; onOpenChange: (open: boolean) => void; onStarted: (job: TemplateBuildJob) => void; onCaptureInstead: () => void
}) {
  const workspace = useCurrentWorkspaceId(), active = useActiveProject(), queryClient = useQueryClient()
  const storageKey = `corevelos.docker-template.v1:${workspace}:${active.activeProjectId}`
  const [recovery, setRecovery] = useState<Recovery | null>(() => readRecovery(storageKey))
  const recoveryRef = useRef(recovery)
  const [source, setSource] = useState<PrepareDockerTemplateBody['source']>('archive')
  const [files, setFiles] = useState<DockerInputFile[]>([]), [excluded, setExcluded] = useState<string[]>([])
  const [name, setName] = useState(''), [image, setImage] = useState(''), [dockerfile, setDockerfile] = useState('Dockerfile')
  const [reviewed, setReviewed] = useState(false), [prepared, setPrepared] = useState(false)
  const [busy, setBusy] = useState(false), [progress, setProgress] = useState(''), [error, setError] = useState('')
  const abort = useRef<AbortController | null>(null)
  const capabilities = useTemplateBuildCapabilities(open), templates = useTemplates({ source: 'platform' })
  const docker = templates.data?.find(template => template.status === 'READY' && template.aliases.includes('corevelos-docker'))
  const save = (next: Recovery | null) => {
    // Durability must succeed BEFORE allocating a charged resource.
    if (next) localStorage.setItem(storageKey, JSON.stringify(next))
    else localStorage.removeItem(storageKey)
    recoveryRef.current = next; setRecovery(next)
  }
  useEffect(() => {
    const next = readRecovery(storageKey)
    recoveryRef.current = next; setRecovery(next); setFiles([]); setError(''); setReviewed(false); setPrepared(false)
    setSource(next?.manifest?.source ?? 'archive'); setImage(next?.manifest?.image ?? ''); setDockerfile(next?.manifest?.dockerfile ?? 'Dockerfile'); setName(next?.name ?? '')
    return () => abort.current?.abort()
  }, [storageKey])
  useEffect(() => () => abort.current?.abort(), [])
  const preparation = useQuery({
    queryKey: ['docker-template-preparation', workspace, active.activeProjectId, recovery?.sandboxId, recovery?.buildId],
    queryFn: ({ signal }) => api.dockerTemplatePreparation(recovery!.sandboxId!, recovery!.buildId, signal),
    enabled: open && !!recovery?.sandboxId && ['building', 'prepared'].includes(recovery.stage),
    refetchInterval: query => query.state.data?.state === 'ready' || query.state.data?.state === 'failed' ? false : 3000,
    retry: false,
  })
  useEffect(() => {
    if (preparation.data?.state === 'ready' && recovery?.stage === 'building') save({ ...recovery, stage: 'prepared' })
  }, [preparation.data, recovery]) // eslint-disable-line react-hooks/exhaustive-deps

  const select = (selected: FileList | null, folder: boolean) => {
    if (!selected) return
    try {
      const incoming = Array.from(selected)
      const selection = source === 'archive' ? { paths: incoming.map(file => file.name), excluded: [] } : dockerContextFiles(incoming, folder)
      const byPath = new Map(incoming.map(file => {
        const original = folder ? (file.webkitRelativePath || file.name) : file.name
        const key = folder && original.includes('/') ? original.slice(original.indexOf('/') + 1) : original
        return [key, file]
      }))
      setFiles(selection.paths.map(path => ({ path, file: byPath.get(path)!, executable: recoveryRef.current?.manifest?.files.find(file => file.path === path)?.executable ?? false }))); setExcluded(selection.excluded); setReviewed(false); setError('')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Invalid file selection') }
  }
  const showError = (cause: unknown) => {
    if (cause instanceof DOMException && cause.name === 'AbortError') setError('Stopped waiting. The build machine is retained. Continue or delete it below.')
    else if (cause instanceof Error && cause.name !== 'ApiError') setError(cause.message)
    else { const detail = describeError(cause); setError([detail.title, detail.hint].filter(Boolean).join(' ')) }
  }
  const upload = async () => {
    if (busy || !reviewed || !docker || !workspace) return
    setBusy(true); setError(''); abort.current = new AbortController()
    const signal = abort.current.signal
    try {
      const limits = await api.limits(signal)
      const manifest = await dockerInputManifest(source, files, { image, dockerfile, chunkBytes: limits.maxUploadBytes, signal,
        progress: (bytes, total) => setProgress(`Checking inputs: ${Math.round(bytes / Math.max(1, total) * 100)}%`),
      })
      if (new TextEncoder().encode(JSON.stringify(manifest)).byteLength > limits.bodyLimitBytes) throw new Error('The file manifest exceeds this deployment’s JSON request limit. Select fewer files.')
      let record: Recovery = recoveryRef.current ?? { buildId: crypto.randomUUID(), createKey: crypto.randomUUID(), captureKey: crypto.randomUUID(), name: name.trim(), templateId: docker.templateId, timeoutSeconds: Math.min(1200, limits.maxSandboxTimeoutSeconds), stage: 'uploading' }
      if (record.manifest && JSON.stringify(record.manifest) !== JSON.stringify(manifest)) throw new Error('Reselect the original files and settings to continue this upload, or delete the build machine and start again.')
      record = { ...record, manifest }; save(record)
      if (!record.sandboxId) {
        setProgress('Creating a Docker build machine…')
        const sandbox = await api.createSandbox({ template: record.templateId ?? docker.templateId, ...(active.activeProjectId ? { projectId: active.activeProjectId } : {}), timeoutSeconds: Math.min(record.timeoutSeconds ?? 1200, 1200), autoPause: false, exposure: 'restricted', metadata: { 'corevelos.templateBuild': 'true' } }, signal, record.createKey)
        record = { ...record, sandboxId: sandbox.sandboxId }; save(record)
      }
      const id = record.sandboxId!
      await api.makeDirectory(id, { path: `${DOCKER_TEMPLATE_INPUT_ROOT}/${record.buildId}` }, signal)
      let sent = 0
      const total = files.reduce((sum, file) => sum + file.file.size, 0)
      for (let i = 0; i < files.length; i++) {
        let offset = 0
        for (let part = 0; part < manifest.files[i]!.chunks.length; part++) {
          const chunk = manifest.files[i]!.chunks[part]!
          await api.uploadFile(id, `${DOCKER_TEMPLATE_INPUT_ROOT}/${record.buildId}/${i}-${part}`, files[i]!.file.slice(offset, offset + chunk.bytes), { signal,
            onProgress: progress => setProgress(`Uploading: ${Math.round((sent + progress.loaded) / Math.max(1, total) * 100)}%`),
          })
          offset += chunk.bytes; sent += chunk.bytes
        }
      }
      // Persist first: if the POST response is lost, poll before replaying it.
      save({ ...record, stage: 'building' }); setProgress('Preparing the image…')
      await api.prepareDockerTemplate(id, record.buildId, manifest, signal)
      await preparation.refetch()
    } catch (cause) { showError(cause) }
    finally { setBusy(false); abort.current = null }
  }
  const capture = async () => {
    const record = recoveryRef.current
    if (!record?.sandboxId || busy || (!prepared && record.stage !== 'capturing')) return
    setBusy(true); setError(''); abort.current = new AbortController()
    const signal = abort.current.signal
    try {
      save({ ...record, stage: 'capturing' })
      const job = await api.captureTemplate({ sandboxId: record.sandboxId, dockerBuildId: record.buildId, ...(record.name ? { name: record.name } : {}), prepared: true }, record.captureKey, signal)
      signal.throwIfAborted()
      save({ ...record, stage: 'complete', job }); onStarted(job)
      void queryClient.invalidateQueries({ queryKey: ['templates'] })
    } catch (cause) {
      if (isApiError(cause) && cause.code === 'template_source_invalid') {
        save({ ...record, stage: 'prepared' }); setPrepared(false)
      }
      showError(cause)
    }
    finally { setBusy(false); abort.current = null }
  }
  const remove = async () => {
    const record = recoveryRef.current
    if (busy || record?.stage === 'capturing') return
    setBusy(true); setError('')
    try {
      if (record?.job) {
        const status = await api.templateBuildStatus(record.job.templateId, record.job.buildId)
        if (!['ready', 'failed'].includes(status.state)) throw new Error('Keep the build machine until template capture finishes.')
      }
      let sourceId = record?.sandboxId
      if (record && !sourceId && record.templateId) {
        // Resolve the saved create key before forgetting an uncertain allocation.
        try {
          const source = await api.createSandbox({ template: record.templateId, ...(active.activeProjectId ? { projectId: active.activeProjectId } : {}), timeoutSeconds: Math.min(record.timeoutSeconds ?? 1200, 1200), autoPause: false, exposure: 'restricted', metadata: { 'corevelos.templateBuild': 'true' } }, undefined, record.createKey)
          sourceId = source.sandboxId; save({ ...record, sandboxId: sourceId })
        } catch (reconcileCause) {
          if (isApiError(reconcileCause) && [400, 402, 403, 404, 409, 422, 429].includes(reconcileCause.status)) sourceId = undefined
          else throw reconcileCause
        }
      }
      if (sourceId) {
        try { await api.deleteSandbox(sourceId) } catch (cause) { if (!isNotFound(cause)) throw cause }
      }
      save(null); setFiles([]); setPrepared(false); setProgress('')
      void queryClient.invalidateQueries({ queryKey: ['sandboxes'] })
    } catch (cause) { showError(cause) }
    finally { setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={value => { if (!busy) onOpenChange(value) }}>
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader><DialogTitle>Build a Docker template</DialogTitle><DialogDescription>Upload a saved image or build from your files, then save a private Docker machine template.</DialogDescription></DialogHeader>
      <div className="max-h-[65vh] space-y-4 overflow-y-auto px-5 py-4">
        <p className="text-sm text-text-secondary">Your image runs inside Docker in a machine. Start it with <code>corevelos-image run</code>. Commands and files in the console use the machine environment; use Docker to work inside your image. Builds and retained templates use your workspace balance and storage.</p>
        {capabilities.isPending ? <p>Checking build availability…</p> : !capabilities.data?.sandboxCapture ? <Alert variant="warn" title="Template capture unavailable">{capabilities.isError ? 'Could not check template availability. Reopen this dialog to retry.' : 'This deployment has not enabled template capture (configure CUBE_TEMPLATE_CAPTURE_MODE=api or master on the API).'}</Alert> : !docker ? <Alert variant="warn" title="Docker template unavailable">A ready published Docker template is required.</Alert> : null}
        {error ? <Alert variant="warn" title="Build needs attention">{error}</Alert> : null}
        {recovery?.sandboxId ? <p className="text-sm">Build machine: <code className="select-all">{recovery.sandboxId}</code>. <ConsoleLink to="/machines/$sandboxId" params={{ sandboxId: recovery.sandboxId }} target="_blank" rel="noreferrer" className="underline">Open build machine</ConsoleLink>. Kept until you delete it; its {(recovery.timeoutSeconds ?? 1200) / 60}-minute lifetime starts at creation.</p> : null}
        {!recovery || recovery.stage === 'uploading' ? <>
          <Field label="Input">{control => <select {...control} className="h-9 rounded-md border border-border-default bg-surface-control px-3 text-sm" value={source} disabled={busy} onChange={event => { setSource(event.target.value as typeof source); setFiles([]); setExcluded([]); setReviewed(false) }}><option value="archive">Saved Docker image</option><option value="context">Dockerfile and files / folder</option><option value="registry">Public registry image</option></select>}</Field>
          {source === 'archive' ? <><p className="text-sm text-text-secondary">Export with <code>docker save -o image.tar your-image:tag</code>. Choose the resulting .tar or compressed archive. A container filesystem from <code>docker export</code> is not an image.</p><Input type="file" disabled={busy} accept=".tar,.gz,.tgz,.bz2,.xz,.zst" onChange={event => { select(event.target.files, false); event.target.value = '' }} /></> : source === 'context' ? <>
            <Field label="Choose files">{control => <Input {...control} type="file" multiple disabled={busy} onChange={event => { select(event.target.files, false); event.target.value = '' }} />}</Field>
            <Field label="Or choose a folder">{control => <Input {...control} type="file" multiple ref={node => { node?.setAttribute('webkitdirectory', '') }} disabled={busy} onChange={event => { select(event.target.files, true); event.target.value = '' }} />}</Field>
            <Field label="Dockerfile path" hint="Relative to the selected folder. Select executable scripts/binaries in the file list below; browsers do not preserve Unix file permissions.">{control => <Input {...control} value={dockerfile} disabled={busy} onChange={event => setDockerfile(event.target.value)} />}</Field>
          </> : null}
          {source !== 'context' ? <Field label={source === 'registry' ? 'Image reference' : 'Image tag or ID (optional)'} hint={source === 'registry' ? 'Public Linux image matching the machine architecture. Pin a digest for repeatable builds.' : 'Required only when the archive contains multiple images.'}>{control => <Input {...control} value={image} disabled={busy} onChange={event => setImage(event.target.value)} placeholder="my-image:tag" />}</Field> : null}
          <Field label="Template name">{control => <Input {...control} value={name} disabled={busy || !!recovery} maxLength={128} onChange={event => setName(event.target.value)} />}</Field>
          {files.length ? <details className="text-sm"><summary>{files.length} selected files · {(files.reduce((sum, item) => sum + item.file.size, 0) / 1024 ** 2).toFixed(1)} MiB</summary><ul className="max-h-36 overflow-y-auto">{files.map(file => <li key={file.path} className="flex items-center justify-between gap-2 break-all font-mono text-xs"><span>{file.path}</span>{source === 'context' ? <label className="flex shrink-0 items-center gap-1"><input type="checkbox" disabled={busy} checked={file.executable ?? false} onChange={event => { setFiles(previous => previous.map(item => item.path === file.path ? { ...item, executable: event.target.checked } : item)); setReviewed(false) }} />Executable</label> : null}</li>)}</ul></details> : null}
          {excluded.length ? <p className="text-xs text-text-secondary">Excluded {excluded.length} files under credential, version-control and dependency paths, including .env files. Docker also applies your .dockerignore during the build.</p> : null}
          <p className="text-xs text-text-secondary">Up to 2 GiB and 2000 files. Available machine disk may impose a smaller limit; image extraction and Docker’s sparse overlay2 storage need additional space.</p>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={reviewed} disabled={busy} onChange={event => setReviewed(event.target.checked)} />I reviewed the selected files and image layers and removed credentials and private data that must not be saved in a reusable template.</label>
        </> : null}
        {recovery && ['building', 'prepared'].includes(recovery.stage) ? <>
          <p role="status" className="text-sm">{preparation.data?.phase ?? 'Checking image preparation…'}</p>
          {preparation.data?.message ? <Alert variant="warn" title="Preparation result">{preparation.data.message}</Alert> : null}
          {preparation.error ? <Alert variant="warn" title="Status unavailable">{describeError(preparation.error).title} Preserve the build machine and check again.</Alert> : null}
          {preparation.data?.log ? <details><summary className="text-sm">Build log</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{preparation.data.log}</pre></details> : null}
          <Button variant="ghost" size="sm" onClick={() => { void preparation.refetch() }}>Check status</Button>
          {preparation.error && recovery.manifest ? <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setBusy(true); void api.prepareDockerTemplate(recovery.sandboxId!, recovery.buildId, recovery.manifest!).then(() => preparation.refetch()).catch(showError).finally(() => setBusy(false)) }}>Reconnect preparation</Button> : null}
        </> : null}
        {recovery?.stage === 'prepared' ? <><p className="text-sm text-text-secondary">Open the build machine and run <code>corevelos-image run</code> to verify your image. Capture stops the managed Docker daemon before saving.</p><label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={prepared} onChange={event => setPrepared(event.target.checked)} />I verified the image and confirm this machine contains no credentials or customer data. Capture saves disk and memory.</label></> : null}
        {recovery?.stage === 'capturing' ? <Alert variant="info" title="Capture requires reconciliation">Retry capture below with the same request key. Preserve this machine if the API reports an unconfirmed native job.</Alert> : null}
        {recovery?.job ? <Alert variant="info" title="Template capture started">Keep this machine until capture is ready. The template monitor shows progress. Fresh machines can run <code>corevelos-image run</code>; use <code>corevelos-image docker</code> for Docker options.</Alert> : null}
        {busy && progress ? <p role="status" className="text-sm">{progress}</p> : null}
      </div>
      <DialogFooter>
        {recovery ? <Button type="button" variant="ghost" disabled={busy || recovery.stage === 'capturing'} onClick={() => { void remove() }}>Delete build machine</Button> : <Button type="button" variant="ghost" onClick={onCaptureInstead}>Capture an existing machine</Button>}
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Close</Button>
        {busy ? <Button type="button" variant="ghost" onClick={() => abort.current?.abort()}>Stop waiting</Button> : !recovery || recovery.stage === 'uploading' ? <Button disabled={!reviewed || !capabilities.data?.sandboxCapture || !docker} onClick={() => { void upload() }}>{recovery ? 'Continue upload' : 'Prepare image'}</Button> : recovery.stage === 'prepared' || recovery.stage === 'capturing' ? <Button disabled={!prepared && recovery.stage !== 'capturing'} onClick={() => { void capture() }}>Capture template</Button> : recovery.job ? <Button onClick={() => onStarted(recovery.job!)}>View template build</Button> : null}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
