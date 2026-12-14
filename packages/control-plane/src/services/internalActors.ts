/**
 * Unforgeable in-process symbols identifying platform-owned internal actors
 * operating on managed runtime VMs (Velos AI and Managed PostgreSQL).
 *
 * External HTTP callers, JWTs, API keys, and MCP tools can never mint these
 * symbols, allowing `CubeSandboxService` to strictly isolate internal runtime
 * MicroVMs from direct customer sandbox API access while keeping background
 * lifecycle management (pause, resume, archive, stop, delete) functional even
 * if the original creator leaves an organization.
 */
import type { AuthActor } from '../ports/auth.js'

export const velosRuntimeActor = Symbol('corevelos.velosRuntimeActor')
export const managedDatabaseActor = Symbol('corevelos.managedDatabaseActor')

export type VelosRuntimeActor = AuthActor & { [velosRuntimeActor]: true }
export type ManagedDatabaseActor = AuthActor & { [managedDatabaseActor]: true }

export function asVelosRuntimeActor(actor: AuthActor): VelosRuntimeActor {
  return { ...actor, [velosRuntimeActor]: true }
}

export function asManagedDatabaseActor(actor: AuthActor): ManagedDatabaseActor {
  return { ...actor, [managedDatabaseActor]: true }
}
