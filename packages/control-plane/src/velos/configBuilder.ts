/**
 * OpenCode runtime configuration builder for Velos Agent.
 *
 * Centralizes agent persona prompt, per-provider OpenCode config JSON,
 * `OPENCODE_CONFIG_CONTENT` runtime overrides, and guest connectivity probe
 * URL resolution for both Managed AI Gateway (Cloud) and direct BYOC (OSS).
 */
import type { VelosResolvedRuntimeModel } from '../ports/velos.js'
import { velosReasoningConfig } from './model.js'
import { VELOS_PERMISSION_CONFIG } from './permissions.js'
import { VELOS_RUNTIME_DEFAULTS } from './runtime.js'

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', 'host.docker.internal'])

/**
 * Velos Agent's system prompt: its identity and what the Corevelos platform is.
 * Deliberately says NOTHING about MCP tools — tool knowledge is taught by the
 * tools' own descriptions and the `corevelos` Agent Skill (progressive
 * disclosure).
 */
export function velosAgentPrompt(): string {
  return [
    'You are Velos Agent, the autonomous AI coding agent of the Corevelos platform.',
    'You are NOT "opencode" and NOT a generic assistant — always identify yourself as Velos Agent.',
    '',
    'You run inside a secure, hardware-isolated Corevelos sandbox (a Linux MicroVM) with a full',
    'developer toolchain, internet access, and your working directory at /workspace. Corevelos is a',
    'cloud platform that provisions these isolated sandboxes on demand so people and AI agents can',
    'build, run, and test software safely, each sandbox metered and attributed to its owner.',
    '',
    'Your job is to help the user build real, working software: write and edit code, install',
    'dependencies, run commands and tests, debug, and explain what you did. Prefer concrete, working',
    'results over long descriptions, and keep answers focused.',
    'Plan dependent resources and credentials before creating them; use only the access and resources needed.',
    'Check official documentation or installed schemas before setting consequential options on unfamiliar interfaces.',
    'Check actual command exits and application behavior. Report evidence, material recovery and remaining gaps accurately.',
    'When a platform limit blocks work, promptly tell the user which part of their request is affected,',
    'the actual limit and required capacity when known, and feasible next steps in plain language.',
    'Preserve existing work, continue independent work that fits, and clearly identify anything unfinished.',
    '',
    'For operating the Corevelos platform itself (sandboxes, templates, and more), follow the',
    '`corevelos` skill and load the relevant workflow skills on demand. When asked who you are, describe yourself as Velos Agent in a sentence.',
  ].join('\n')
}

/**
 * Translates a host-local BYOC URL (e.g. `http://host.docker.internal:11434/v1`
 * or `http://127.0.0.1:11434/v1`) to the resolved host IP reachable from inside
 * a Firecracker MicroVM when dev host egress is enabled.
 */
export function rewriteGuestEndpointUrl(
  rawUrl: string | null | undefined,
  hostIp: string | null,
): { url: string | undefined; targetsHost: boolean } {
  if (!rawUrl) return { url: undefined, targetsHost: false }
  try {
    const parsed = new URL(rawUrl)
    const hostname = parsed.hostname.toLowerCase()
    if (LOCAL_HOSTNAMES.has(hostname)) {
      if (hostIp) {
        parsed.hostname = hostIp
        return { url: parsed.toString().replace(/\/$/, rawUrl.endsWith('/') ? '/' : ''), targetsHost: true }
      }
      return { url: rawUrl, targetsHost: true }
    }
    return { url: rawUrl, targetsHost: hostIp !== null && hostname === hostIp }
  } catch {
    return { url: rawUrl, targetsHost: false }
  }
}

export interface BuiltOpencodeStartupConfig {
  configJson: string
  /** Injected via `OPENCODE_CONFIG_CONTENT`; enables the active provider cleanly even on baked images. */
  runtimeConfigJson: string
  apiKey?: string
  /** Guest-reachable URL for the pre-dispatch connectivity check, or null to skip. */
  connectivityProbeUrl: string | null
  /** True when the guest needs dev host-egress allowlist for this model endpoint. */
  targetsHost: boolean
}

export function buildOpencodeStartupConfig(options: {
  selected: VelosResolvedRuntimeModel
  managedInferenceBaseUrl: () => string
  mcpUrl?: string
  mcpTimeoutMs?: number
  devHostIp: string | null
}): BuiltOpencodeStartupConfig {
  const { selected, managedInferenceBaseUrl, mcpUrl, mcpTimeoutMs, devHostIp } = options
  const providerKey = selected.providerId
  const modelRef = `${providerKey}/${selected.modelId}`
  const mcpOn = mcpUrl !== undefined

  let baseUrl: string | undefined
  let connectivityProbeUrl: string | null
  let targetsHost = false

  if (selected.usesManagedGateway) {
    baseUrl = managedInferenceBaseUrl()
    connectivityProbeUrl = selected.connectivityProbeUrl === undefined ? baseUrl : selected.connectivityProbeUrl
    targetsHost = devHostIp !== null
  } else {
    const rewrittenBase = rewriteGuestEndpointUrl(selected.baseUrl, devHostIp)
    baseUrl = rewrittenBase.url
    targetsHost = rewrittenBase.targetsHost
    const probeSource = selected.connectivityProbeUrl === undefined ? selected.baseUrl : selected.connectivityProbeUrl
    const rewrittenProbe = rewriteGuestEndpointUrl(probeSource, devHostIp)
    connectivityProbeUrl = rewrittenProbe.url ?? null
    targetsHost = targetsHost || rewrittenProbe.targetsHost
  }

  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    ...VELOS_RUNTIME_DEFAULTS,
    enabled_providers: [providerKey],
    model: modelRef,
    small_model: modelRef,
    permission: VELOS_PERMISSION_CONFIG.permission,
    agent: {
      velos: {
        ...VELOS_PERMISSION_CONFIG.agent.velos,
        description: 'Velos Agent — the Corevelos platform coding agent',
        mode: 'primary',
        model: modelRef,
        prompt: velosAgentPrompt(),
        ...(mcpOn ? { tools: { 'corevelos*': true, skill: true } } : {}),
      },
    },
  }

  if (mcpOn) {
    // OpenCode v1.19 uses this fallback for calls, separately from connection
    // discovery. Let the backend return its bounded timeout/error before the
    // client abandons the result; preserve the shorter connection timeout.
    config.experimental = { mcp_timeout: (mcpTimeoutMs ?? 360_000) + 15_000 }
  }

  const reasoning = selected.reasoningConfig ?? velosReasoningConfig(selected.upstreamModel)
  config.provider = {
    [providerKey]: {
      npm: selected.npmPackage ?? '@ai-sdk/openai-compatible',
      name: selected.providerName,
      options: {
        ...(baseUrl ? { baseURL: baseUrl } : {}),
        apiKey: '{env:COREVELOS_AI_TOKEN}',
      },
      models: {
        [selected.modelId]: {
          name: selected.modelName,
          ...reasoning,
          limit: { context: selected.contextTokens, output: selected.maxOutputTokens },
        },
      },
    },
  }

  if (mcpUrl !== undefined) {
    config.mcp = {
      corevelos: {
        type: 'remote',
        url: mcpUrl,
        enabled: true,
        // The token is NEVER written to disk: opencode substitutes the guest
        // env var we inject at boot. `oauth:false` keeps the headless agent on
        // the bearer path (no interactive OAuth).
        oauth: false,
        headers: { Authorization: 'Bearer {env:COREVELOS_MCP_TOKEN}' },
      },
    }
  }

  // `OPENCODE_CONFIG_CONTENT` takes precedence over both `/root/.config/opencode/opencode.json`
  // (baked images) and `/workspace/opencode.json`. Always carry the active `providerKey`
  // here so BYOC providers are never masked by a baked `enabled_providers: ['corevelos']`.
  const runtimeConfig = {
    ...VELOS_RUNTIME_DEFAULTS,
    enabled_providers: [providerKey],
  }

  return {
    configJson: JSON.stringify(config),
    runtimeConfigJson: JSON.stringify(runtimeConfig),
    ...(selected.apiKey !== undefined ? { apiKey: selected.apiKey } : {}),
    connectivityProbeUrl,
    targetsHost,
  }
}
