import type { HostedService, SandboxDto } from '@corevelos/contract'

/** A binding is routing configuration, not a health or connectivity probe. */
export function serviceBindingState(service: HostedService) {
  if (service.mode === 'worker') return service.sandboxId
    ? { label: 'Active release', variant: 'neutral' as const }
    : { label: 'No active release', variant: 'outline' as const }
  if (service.pendingSandboxId)
    return {
      label: service.sandboxId ? 'Switching machine' : 'Connecting',
      variant: 'pausing' as const,
    }
  if (service.sandboxId) return { label: 'Connected', variant: 'neutral' as const }
  return { label: 'Not connected', variant: 'outline' as const }
}

export function applicationStatus(service: HostedService) {
  switch (service.latestDeployment?.status) {
    case 'queued': return { label: 'Queued', variant: 'info' as const }
    case 'deploying': return { label: 'Deploying', variant: 'info' as const }
    case 'failed': return { label: 'Deploy failed', variant: 'error' as const }
    default: return serviceBindingState(service)
  }
}

export function servicesForMachine(services: readonly HostedService[], sandboxId: string) {
  return services.filter(
    (service) => service.sandboxId === sandboxId || service.pendingSandboxId === sandboxId,
  )
}

export function machineDisplayName(machine: Pick<SandboxDto, 'sandboxId' | 'metadata'>) {
  return machine.metadata.name?.trim() || machine.sandboxId
}

/** Splits the Console's comma/newline-separated path filter field into patterns. */
export function parseHostedPathFilterInput(value: string): string[] {
  return value.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean)
}

export function suggestedServiceName(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 32)
    .replace(/^-+|-+$/g, '')
}

export const SERVICE_ACCESS = {
  https: {
    label: 'Public web URL',
    description: 'Web apps, APIs and WebSockets with a stable HTTPS address.',
  },
  private: {
    label: 'Private connection',
    description:
      'Databases and internal services reached through an authenticated client connector.',
  },
  tcp: {
    label: 'Public TCP',
    description: 'A public TCP address. Your app provides authentication and TLS.',
  },
  worker: { label: 'Background worker', description: 'Run a continuous process without an inbound address.' },
} as const
