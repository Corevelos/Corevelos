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

1. Open **Settings -> Velos AI Providers** in the Corevelos Console.
2. Select a provider, enter a label and API key (plus Base URL for OpenAI-compatible endpoints), and click **Save key**.
3. Keys are encrypted at rest in PostgreSQL (`velos_credentials`) using **AES-256-GCM** bound via AAD to `(subjectId, providerId, credentialId)` with `VELOS_ENCRYPTION_KEY`. Plaintext secrets are never stored in Postgres and never returned by any API endpoint.

### Option 2: Environment Fallbacks

Optionally seed default provider keys in `.env`:

```env
VELOS_ANTHROPIC_API_KEY=sk-ant-...
VELOS_OPENAI_API_KEY=sk-...
VELOS_GOOGLE_API_KEY=...
VELOS_OPENROUTER_API_KEY=...
VELOS_OLLAMA_BASE_URL=http://host.docker.internal:11434/v1
```

## Runtime Template

Point `VELOS_TEMPLATE_ID` to a MicroVM template that includes `opencode` (or fall back to your default `CUBE_TEMPLATE_ID`).
