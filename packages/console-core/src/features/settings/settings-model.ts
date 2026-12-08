import { ProjectIdSchema } from '@corevelos/contract'
import { z } from 'zod'

/** Stable section IDs keep bookmarks and future sections independent of layout. */
export const SETTINGS_SECTIONS = [
  { id: 'account', label: 'Account', description: 'Your personal details and account email.' },
  {
    id: 'security',
    label: 'Security',
    description: 'Manage how you sign in and access your account.',
  },
  { id: 'preferences', label: 'Preferences', description: 'Make the console feel right for you.' },
  {
    id: 'workspace',
    label: 'Workspace',
    description: 'Choose where you work and manage your team.',
  },
  { id: 'projects', label: 'Projects', description: 'Manage projects, resource limits, and access in this workspace.' },
] as const

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id']
export const SettingsSearchSchema = z.object({
  section: z
    .enum(SETTINGS_SECTIONS.map(({ id }) => id))
    .optional()
    .catch(undefined),
  project: ProjectIdSchema.optional().catch(undefined),
  create: z.literal('project').optional().catch(undefined),
  projectTab: z.enum(['general', 'access']).optional().catch(undefined),
})

/** Provider identifiers stay behind the UI; unknown methods never leak raw names. */
export function signInLabel(method: string | null): string {
  switch (method?.toLowerCase()) {
    case 'password':
      return 'Email and password'
    case 'googleoauth':
      return 'Google'
    case 'githuboauth':
      return 'GitHub'
    case 'sso':
      return 'Single sign-on'
    case 'passkey':
      return 'Passkey'
    case 'magicauth':
      return 'Email code'
    default:
      return 'Connected account'
  }
}
