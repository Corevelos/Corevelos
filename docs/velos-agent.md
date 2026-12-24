# Velos AI Agent (BYOC)

Velos is Corevelos's built-in autonomous coding agent that runs inside an isolated MicroVM sandbox with live terminal, workspace file explorer, and MCP tool access.

In self-hosted Corevelos, Velos runs strictly in **Bring Your Own Credentials (BYOC)** mode — your API keys stay on your own server and talk directly to your chosen LLM provider.

## Supported Providers

- **Anthropic** (Claude models)
- **OpenAI** (GPT / o-series models)
- **Google Gemini**
- **OpenRouter**
- **OpenAI-Compatible Endpoints** (Ollama, vLLM, LiteLLM, LM Studio, local inference servers)

## Configuring Credentials

### Option 1: Operator Console UI (Recommended)

1. Open **Settings → Velos Agent LLM Credentials (BYOC)** in the Corevelos Console.
2. Select a provider, enter a label and API key (optional for local keyless OpenAI-compatible servers such as Ollama/vLLM; Base URL is required for OpenAI-compatible endpoints), optionally enter a custom Model ID, and click **Save key**.
3. Keys are encrypted at rest in PostgreSQL (`velos_credentials`) using **AES-256-GCM** bound via AAD to `(subjectId, providerId, credentialId)` with `VELOS_ENCRYPTION_KEY`. Plaintext secrets are never stored in Postgres and never returned by any API endpoint.

> **Production persistence:** Set `VELOS_ENCRYPTION_KEY` explicitly (`openssl rand -base64 32`) or mount a persistent `COREVELOS_DATA_DIR` so saved BYOC credentials remain decryptable across container restarts.

### Option 2: Environment Fallbacks

Optionally seed default provider keys and preferred defaults in `.env`:

```env
VELOS_ANTHROPIC_API_KEY=sk-ant-...
VELOS_OPENAI_API_KEY=sk-...
VELOS_GOOGLE_API_KEY=...
VELOS_OPENROUTER_API_KEY=...
VELOS_OLLAMA_BASE_URL=http://host.docker.internal:11434/v1
VELOS_OLLAMA_MODEL=qwen2.5-coder:14b
# Optional preferred initial model for new conversations (defaults to first configured provider)
VELOS_DEFAULT_PROVIDER_ID=anthropic
VELOS_DEFAULT_MODEL_ID=claude-sonnet-4-5
```

When using a local inference server (`localhost`, `127.0.0.1`, or `host.docker.internal`), set `VELOS_MCP_ALLOW_HOST=true` in development so the MicroVM sandbox can reach the host IP on your local machine.

> **Node-level egress policy (CubeSandbox v0.9.1+):** if the runtime node enables the global egress denylist (`common.global_egress_policy.deny_enabled: true`), its `deny_out` CIDRs override the Velos host-egress `allowOut` rule and also override `operator_allow_out`. Narrow or remove the host's CIDR (for example `<hostIp>/32`) from `deny_out` before enabling the denylist.

## Runtime Template

Point `VELOS_TEMPLATE_ID` to a MicroVM template that includes `opencode` (or fall back to your default `CUBE_TEMPLATE_ID`). If the configured template does not have `opencode` installed, Velos reports a clear startup error guiding you to configure `VELOS_TEMPLATE_ID`.
