/** Tools execute autonomously inside the conversation's isolated MicroVM. */
export const VELOS_PERMISSION_CONFIG = {
  permission: 'allow',
  agent: { velos: { permission: 'allow' } },
} as const

/** Session rules are evaluated after agent rules, including persisted ones. */
export const VELOS_SESSION_PERMISSION = [{ permission: '*', pattern: '*', action: 'allow' }] as const
