// Exec-form Docker HEALTHCHECK (no shell required in slim/distroless runtime).
try {
  const port = process.env.PORT || '8787'
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(8_000) })
  if (!response.ok) process.exitCode = 1
  await response.body?.cancel()
} catch {
  process.exitCode = 1
}
export {}
