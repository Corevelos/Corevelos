import type { SandboxDetailDto } from '@corevelos/contract'

import { toolbarControlClassName } from '../../components/ui/control-styles'
import { CopyButton } from '../../components/ui/copy-button'
import { formatAbsolute, formatMiB } from '../../lib/format'
import { useConsoleFeatures, useConsoleSlots } from '../../runtime/console-context'

import { InspectRow, InspectSection } from './inspect-layout'
import { effectiveSandboxEndAt, isEffectiveUnlimited } from './sandbox-state'

/** Customer-provided labels only; infrastructure annotations never reach this view. */
export function sandboxUserLabels(metadata: Readonly<Record<string, string>>) {
  return Object.entries(metadata).filter(([key]) =>
    key !== 'name' && key !== 'X-Caller' && !key.startsWith('cube.') && !key.startsWith('corevelos.'),
  )
}

export function Inspector({ sandbox }: { sandbox: SandboxDetailDto }) {
  const features = useConsoleFeatures()
  const slots = useConsoleSlots()
  const labels = sandboxUserLabels(sandbox.metadata)
  const name = sandbox.metadata.name?.trim()
  const mounts = sandbox.volumeMounts ?? []
  const cpu = sandbox.cpuCount ?? (sandbox.cpuMilli === undefined ? undefined : sandbox.cpuMilli / 1000)
  const effectiveEndAt = effectiveSandboxEndAt(sandbox)
  const unlimited = isEffectiveUnlimited(sandbox)

  const extraInspectorRows =
    slots.sandboxInspectorRows !== undefined ? slots.sandboxInspectorRows(sandbox) : null

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <InspectSection title="Overview">
        <dl className="divide-y divide-border-subtle">
          {name ? <InspectRow label="Name">{name}</InspectRow> : null}
          <InspectRow label="Machine ID">
            <span className="flex min-w-0 items-start gap-2">
              <span className="min-w-0 flex-1 font-mono text-xs break-all">{sandbox.sandboxId}</span>
              <CopyButton value={sandbox.sandboxId} label="machine ID" className={toolbarControlClassName} />
            </span>
          </InspectRow>
          <InspectRow label="Template">{sandbox.alias || sandbox.template}</InspectRow>
          <InspectRow label="Created">{formatAbsolute(sandbox.startedAt)}</InspectRow>
          {extraInspectorRows}
        </dl>
      </InspectSection>

      <InspectSection title="Runtime">
        <dl className="divide-y divide-border-subtle">
          <InspectRow label="Scheduled expiry">
            {unlimited
              ? features.billing
                ? 'Unlimited while funded'
                : 'Unlimited'
              : effectiveEndAt
                ? formatAbsolute(effectiveEndAt)
                : 'Not available'}
          </InspectRow>
          {!unlimited ? (
            <InspectRow label="When time expires">
              {sandbox.autoPause === undefined ? 'Not available' : sandbox.autoPause ? 'Pause machine' : 'Delete machine'}
            </InspectRow>
          ) : null}
          {sandbox.autoResume === undefined ? null : (
            <InspectRow label="Resume on access">{sandbox.autoResume ? 'Enabled' : 'Disabled'}</InspectRow>
          )}
          {sandbox.restartStatus ? <>
            <InspectRow label="Restart policy">{sandbox.restartStatus.restartPolicy}</InspectRow>
            <InspectRow label="Restart status">{sandbox.restartStatus.restartState} · {sandbox.restartStatus.restartCount} restarts</InspectRow>
            {sandbox.restartStatus.lastExitReason ? <InspectRow label="Last exit">{sandbox.restartStatus.lastExitReason}</InspectRow> : null}
            {sandbox.restartStatus.nextRestartAt ? <InspectRow label="Next restart">{formatAbsolute(sandbox.restartStatus.nextRestartAt)}</InspectRow> : null}
          </> : null}
        </dl>
      </InspectSection>

      <InspectSection title="Resources">
        <dl className="divide-y divide-border-subtle">
          <InspectRow label="CPU">{cpu === undefined ? 'Not available' : `${cpu} ${cpu === 1 ? 'vCPU' : 'vCPUs'}`}</InspectRow>
          <InspectRow label="Memory">{sandbox.memoryMB === undefined ? 'Not available' : formatMiB(sandbox.memoryMB)}</InspectRow>
          {sandbox.diskSizeMB !== undefined && sandbox.diskSizeMB > 0 ? (
            <InspectRow label="Root disk">{formatMiB(sandbox.diskSizeMB)} (temporary)</InspectRow>
          ) : null}
          {sandbox.configuredQos?.network ? <InspectRow label="Network ceilings">
            {[sandbox.configuredQos.network.bandwidthMbps === undefined ? null : `${sandbox.configuredQos.network.bandwidthMbps} Mbps`,
              sandbox.configuredQos.network.packetsPerSecond === undefined ? null : `${sandbox.configuredQos.network.packetsPerSecond} packets/s`].filter(Boolean).join(' · ')}
          </InspectRow> : null}
          {sandbox.configuredQos?.blockIo ? <InspectRow label="Disk I/O ceilings">
            {[sandbox.configuredQos.blockIo.throughputMiBps === undefined ? null : `${sandbox.configuredQos.blockIo.throughputMiBps} MiB/s`,
              sandbox.configuredQos.blockIo.iops === undefined ? null : `${sandbox.configuredQos.blockIo.iops} IOPS`].filter(Boolean).join(' · ')}
          </InspectRow> : null}
        </dl>
      </InspectSection>

      <InspectSection title="Labels">
        {labels.length === 0 ? <p className="text-sm text-text-muted">No labels added.</p> : (
          <dl className="divide-y divide-border-subtle">
            {labels.map(([key, value]) => <InspectRow key={key} label={key}><span className="font-mono text-xs break-all">{value}</span></InspectRow>)}
          </dl>
        )}
      </InspectSection>

      {mounts.length === 0 ? null : (
        <InspectSection title="Attached volumes" className="lg:col-span-2">
          <ul className="divide-y divide-border-subtle">
            {mounts.map(mount => (
              <li key={`${mount.name}:${mount.path}`} className="flex flex-wrap items-start justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <p className="text-sm break-words text-text-primary">{mount.name}</p>
                  <p className="mt-1 font-mono text-xs break-all text-text-muted">{mount.path}</p>
                </div>
                <span className="text-xs text-text-muted">{mount.readOnly ? 'Read only' : 'Read and write'}</span>
              </li>
            ))}
          </ul>
        </InspectSection>
      )}
    </div>
  )
}
