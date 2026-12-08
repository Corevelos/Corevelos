export type MachineRunMode = 'always-on' | 'timed'
export type MachineRestartPolicy = 'Never' | 'OnFailure' | 'Always'

export function machineLifecycle(
  requestedMode?: MachineRunMode,
  requestedRestart?: MachineRestartPolicy,
) {
  const mode = requestedMode ?? 'always-on'
  return {
    mode,
    unlimited: mode === 'always-on',
    restartPolicy: requestedRestart ?? (mode === 'always-on' ? 'Always' : 'Never'),
  }
}
