/**
 * Port between harness execution (AgentService / SwarmService) and the
 * account-level credential store. Resolution turns the active accounts of a
 * profile into the exact environment and login files a harness expects, for
 * one harness only (least privilege: a Claude run never receives an OpenAI key).
 */
import type { AgentHarness, AgentLoginFile } from '@corevelos/contract'

import type { AuthActor } from '../ports/auth.js'

export interface AgentCredentialInjection {
  env: Record<string, string>
  loginFiles: AgentLoginFile[]
}

export interface AgentCredentialResolver {
  /**
   * @param profile profile id or name; undefined selects the caller's default profile
   * @param explicitEnv the caller's explicit env (returned env is merged under it by the caller)
   */
  resolveHarnessCredentials(
    user: AuthActor,
    profile: string | undefined,
    harness: AgentHarness,
    explicitEnv?: Record<string, string>,
  ): Promise<AgentCredentialInjection>
}

export const EMPTY_CREDENTIAL_INJECTION: AgentCredentialInjection = { env: {}, loginFiles: [] }
