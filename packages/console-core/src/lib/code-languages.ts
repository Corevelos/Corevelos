import type { RunCodeLanguage } from '@corevelos/contract'

/** Never select an unsupported fallback; an empty or unknown inventory blocks Run. */
export function selectedCodeLanguage(
  available: readonly RunCodeLanguage[] | undefined,
  preferred: RunCodeLanguage,
): RunCodeLanguage | null {
  if (!available?.length) return null
  return available.includes(preferred) ? preferred : available[0] ?? null
}
