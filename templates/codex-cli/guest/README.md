# Corevelos Codex CLI MicroVM (`corevelos-codex-cli`)

Preinstalled tools:
- `codex` (`/usr/local/bin/codex`, pinned native Linux `x86_64` musl binary, no duplicate npm copy)
- `git`, `rg` (`ripgrep`), `fd` (`fd-find`), `jq`, `curl`, `ssh`, `tmux`, `patch`, `unzip`, `bwrap` (`bubblewrap`)
- `gcc`/`g++`/`make` (`build-essential`), `python3`, `python3-venv`, `uv`, Node.js 24 LTS (`node`, `npm`, `pnpm`)
- Default workspace: `/workspace`

## Quick start (headless non-interactive run)

Inside a Corevelos MicroVM (where the KVM MicroVM itself is the isolation boundary):

```bash
# Direct OpenAI key (passed in command env — never baked into the image):
CODEX_API_KEY="$YOUR_KEY" \
  codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -C /workspace "Inspect this repository and run tests"

# Using a custom OpenAI-compatible proxy (e.g. Corevelos hosted model gateway):
corevelos-codex-configure --base-url "https://proxy.example.com/v1" --model "gpt-5-codex"
CODEX_API_KEY="$YOUR_KEY" \
  codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -C /workspace "Fix the failing unit test"
```

Note: Top-level `openai_base_url` in `$CODEX_HOME/config.toml` (written by `corevelos-codex-configure --base-url ...`) is used instead of the deprecated `OPENAI_BASE_URL` environment variable.
