/**
 * Core workspace membership provider port for `routes/projects.ts`.
 *
 * Core project management only needs a list of external organization memberships
 * (if any) when building the workspace switcher feed (`GET /api/v1/projects/workspaces`).
 * - OSS wires `singleWorkspaceMembershipProvider` (returns `[]`, single personal workspace).
 * - Multi-tenant deployments wire their external organization membership provider.
 */
import type { OrgMembershipSummary } from '../projects/service.js'

export interface WorkspaceMembershipProvider {
  listActiveOrganizationMemberships(userSub: string): Promise<OrgMembershipSummary[]>
}

export const singleWorkspaceMembershipProvider: WorkspaceMembershipProvider = {
  async listActiveOrganizationMemberships() {
    return []
  },
}
