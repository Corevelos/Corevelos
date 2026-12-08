/** Credential-free DNS/TCP/TLS probe run in the sandbox whose egress matters. */
export function egressProbeCommand(endpoint: string): string | null {
  let url: URL
  try { url = new URL(endpoint) } catch { return null }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  // Probe only the origin: never put endpoint credentials, query parameters or
  // paths in process metadata. Do not follow redirects to a different service.
  const origin = url.origin.replaceAll("'", "'\\''")
  // CubeVS's deployed data plane is IPv4. Do not wait for unsupported AAAA
  // resolution before checking the transport the sandbox can actually use.
  return `curl --ipv4 --silent --head --output /dev/null --connect-timeout 3 --max-time 6 --write-out 'VELOS_NETWORK %{exitcode} %{http_code} %{time_namelookup} %{time_connect}' --url '${origin}' 2>/dev/null`
}

export function egressProbeFailure(result: { exitCode: number; stdout: string }): string | null {
  const marker = /VELOS_NETWORK (\d+) (\d{3}) ([\d.]+) ([\d.]+)/.exec(result.stdout)
  if (result.exitCode === 0 && marker && Number(marker[2]) >= 100) return null
  const code = marker ? Number(marker[1]) : result.exitCode
  const reason = code === 6
    ? 'DNS resolution failed'
    : code === 28 && marker && Number(marker[3]) === 0 && Number(marker[4]) === 0
      ? 'DNS resolution or initial connection timed out'
    : [35, 51, 58, 60, 77, 83, 90, 91].includes(code)
      ? 'TLS verification or handshake failed'
      : code === 127
        ? 'the agent template is missing curl'
        : 'the provider connection failed or timed out'
  return reason
}

export interface GuestConnectivityResult {
  ok: boolean
  attempts: number
  reason: string | null
  exitCode: number
  httpStatus?: number
}

/** Retry only credential-free DNS/connection timeouts, within one total deadline.
 * No service restart, alternate destination, disabled TLS, or model dispatch.
 */
export async function probeGuestConnectivity(options: {
  endpoint: string
  runCommand: (command: string, timeoutMs: number) => Promise<{ exitCode: number; stdout: string }>
  deadlineMs: number
  maxAttempts?: number
  now?: () => number
}): Promise<GuestConnectivityResult> {
  const command = egressProbeCommand(options.endpoint)
  if (command === null) throw new Error('Guest connectivity probe requires an HTTP(S) endpoint')
  const now = options.now ?? Date.now
  const maxAttempts = Math.min(3, Math.max(1, options.maxAttempts ?? 2))
  let last: GuestConnectivityResult = { ok: false, attempts: 0, reason: 'Connectivity probe deadline expired', exitCode: 28 }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remaining = Math.floor(options.deadlineMs - now())
    if (remaining <= 0) break
    const result = await options.runCommand(command, Math.min(8_000, remaining))
    const reason = egressProbeFailure(result)
    const status = /VELOS_NETWORK \d+ (\d{3}) /.exec(result.stdout)
    last = { ok: reason === null, attempts: attempt, reason, exitCode: result.exitCode,
      ...(status ? { httpStatus: Number(status[1]) } : {}) }
    if (last.ok || ![6, 28].includes(result.exitCode)) return last
  }
  return last
}
