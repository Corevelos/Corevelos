import { ArrowRight } from 'lucide-react'
import { useState } from 'react'
import type { TemplateSummary } from '@corevelos/contract'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../../components/ui/dialog'
import { useTemplate } from '../../lib/api/core-hooks'
import { templateGuide } from '../../lib/template-guides'
import { isTemplateBuilding, templateName } from '../../lib/templates'

export function TemplateGettingStarted({
  template,
  canCreateVm = true,
  onCreateVm,
}: {
  template: TemplateSummary
  canCreateVm?: boolean
  onCreateVm?: (template: TemplateSummary) => void
}) {
  const [open, setOpen] = useState(false)
  const guide = templateGuide(template)
  const ready = template.status.toUpperCase() === 'READY'
  const detail = useTemplate(template.templateId, { enabled: open && ready })
  const qos = detail.data?.configuredQos
  const limits = [
    qos?.network?.bandwidthMbps === undefined ? undefined : `${qos.network.bandwidthMbps} Mbps`,
    qos?.network?.packetsPerSecond === undefined ? undefined : `${qos.network.packetsPerSecond} packets/s`,
    qos?.blockIo?.throughputMiBps === undefined ? undefined : `${qos.blockIo.throughputMiBps} MiB/s`,
    qos?.blockIo?.iops === undefined ? undefined : `${qos.blockIo.iops} IOPS`,
  ].filter(Boolean)
  const failed = ['FAILED', 'ERROR'].includes(template.status.toUpperCase())
  const reference = template.aliases[0] || template.templateId
  const openHands = template.source === 'platform' && template.aliases.includes('corevelos-openhands')
  const payload = JSON.stringify({
    template: reference, timeoutSeconds: 600, exposure: 'restricted', autoPause: true,
    ...(openHands ? { envs: {
      OH_SESSION_API_KEYS_0: 'YOUR_RANDOM_SESSION_KEY',
      OH_SECRET_KEY: 'YOUR_INDEPENDENT_STABLE_ENCRYPTION_KEY',
    } } : {}),
  }, null, 2)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs" className="shrink-0 text-text-secondary" aria-label={`Get started with ${templateName(template)}`}>
          Get started <ArrowRight className="size-3.5" aria-hidden />
        </Button>
      </DialogTrigger>
        <DialogContent className="w-[calc(100%_-_2rem)] max-w-xl">
          <DialogHeader>
            <DialogTitle>{templateName(template)}</DialogTitle>
            <DialogDescription>
              {ready ? guide?.description ?? 'Start a machine from this template.' : failed ? 'This build failed and cannot start a machine.' : isTemplateBuilding(template.status) ? 'This build is in progress. Setup is available once it is ready.' : 'This template is not ready to start a machine.'}
            </DialogDescription>
          </DialogHeader>
          {!ready ? (
            <div className="min-w-0 space-y-2 text-sm text-text-secondary">
              <p>{failed && template.kind === 'snapshot' ? 'This snapshot could not be prepared. Review its status on the Snapshots page.' : failed ? 'Review the failure details below. Rebuild from the actions menu to retry the existing specification, or build a new template if the image, command, or health probe needs to change.' : 'Check the build status before creating a machine. Only Ready templates can be used.'}</p>
              {template.lastError ? <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap rounded-md bg-surface-sunken p-3 text-xs text-tone-danger [overflow-wrap:anywhere]">{template.lastError}</pre> : null}
            </div>
          ) : (
            <>
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-text-secondary [overflow-wrap:anywhere]">
                {guide?.start ?? (template.kind === 'snapshot' ? 'Use this snapshot ID as the template when creating a machine to restore the saved workspace.' : 'Create a machine with this template, then open its workspace to run commands and manage files. Custom images need a running guest agent for commands and file access.')}
              </p>
              {template.aliases.length || detail.data?.storageBackend || limits.length ? (
                <dl className="space-y-1 text-xs text-text-secondary">
                  {template.aliases.length ? <div className="flex flex-wrap gap-x-2"><dt>Alias</dt><dd className="break-all font-mono">{template.aliases.join(', ')}</dd></div> : null}
                  {detail.data?.storageBackend ? (
                    <div className="flex gap-2">
                      <dt>Storage backend</dt>
                      <dd className="font-mono">
                        {detail.data.storageBackend === 's3'
                          ? 's3 (removed in CubeSandbox v0.9.1 — recreate this template on cubestor or jfs)'
                          : detail.data.storageBackend === 'cubestor'
                            ? 'cubestor (shared object storage)'
                            : detail.data.storageBackend}
                      </dd>
                    </div>
                  ) : null}
                  {limits.length ? <div className="flex flex-wrap gap-x-2"><dt>Resource ceilings</dt><dd>{limits.join(' · ')}</dd></div> : null}
                </dl>
              ) : null}
              <div className="min-w-0 overflow-hidden rounded-md border border-border-subtle bg-surface-sunken">
                <div className="flex items-center justify-between border-b border-border-subtle px-3 py-1.5">
                  <span className="font-mono text-xs text-text-muted">POST /api/v1/sandboxes</span>
                </div>
                <pre className="overflow-x-auto p-3 text-xs text-text-secondary">{payload}</pre>
              </div>
              <p className="text-xs text-text-muted">Send this request with your workspace API key. {openHands ? 'Replace the credential placeholders with independent secrets stored on your host.' : 'Credentials belong in runtime configuration.'}</p>
              {guide?.source ? (
                <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
                  <a href={guide.downloadUrl ?? '/downloads/corevelos-template-integrations.zip'} download className="text-text-link underline underline-offset-4">{guide.downloadLabel ?? 'Download integration bundle'}</a>
                  <a href={guide.source} target="_blank" rel="noreferrer" className="text-text-link underline underline-offset-4">{guide.sourceLabel ?? 'Official CubeSandbox example'}</a>
                </div>
              ) : null}
              {onCreateVm ? (
                <DialogFooter>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>Close</Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={!canCreateVm}
                    onClick={() => {
                      setOpen(false)
                      onCreateVm(template)
                    }}
                  >
                    Create VM <ArrowRight className="size-3.5" aria-hidden />
                  </Button>
                </DialogFooter>
              ) : null}
            </>
          )}
        </DialogContent>
    </Dialog>
  )
}
