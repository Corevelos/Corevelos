# Corevelos SWE-bench / mini-swe-agent Template (`corevelos-swe-bench`)

Production x86_64 MicroVM combining:
- Modern CubeSandbox `2026.16` runtime (`tini` + `envd 0.5.13` with `-isnotfc`, `:49983/health -> 204`)
- Preinstalled **mini-swe-agent** (`mini`, `mini-extra`) in an isolated Python 3.12 environment (`/opt/swe-agent/venv`) alongside `uv`, `pytest`, `ruff`, `rg`, `fd`, `jq`, `tmux`, `patch`, `diff`, `bwrap`, `sqlite3`, and `build-essential`
- Writable `/workspace` for running SWE-agent on any GitHub repository
- Full backward-compatible `/testbed` Django 4.0 benchmark (`django__django-13447` at `0456d3e42795481a186db05719300691fe2a1029`, `/opt/miniconda3/envs/testbed/bin/python` on default `PATH` in both login and non-login shells)

## Quick Start

1. **In-VM autonomous SWE-agent on any repo (`/workspace`):**
   ```bash
   export OPENAI_API_KEY=...   # or ANTHROPIC_API_KEY / DEEPSEEK_API_KEY / OPENROUTER_API_KEY
   corevelos-swe-configure --model openai/gpt-4.1
   corevelos-swe-run \
     --repo https://github.com/org/repo.git \
     --dir /workspace/repo \
     --task "Fix the failing pagination test and verify with pytest"
   ```

2. **Interactive `mini-swe-agent` inside Terminal:**
   ```bash
   cd /workspace/your-repo
   mini -m anthropic/claude-sonnet-4-5 -t "Investigate and fix issue #42"
   ```

3. **Client-side `corevelos-swe-agent` (SWE-bench `django__django-13447` or custom repo):**
   ```bash
   corevelos-swe-agent --instance django-13447.json --config swebench.yaml --output swe-results
   ```

## Self-Verification

```bash
python3.12 /opt/corevelos/swe-bench/verify-swe.py
```
