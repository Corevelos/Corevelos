import type { TemplateSummary } from '@corevelos/contract'

export interface TemplateGuide {
  title: string
  description: string
  start: string
  source?: string
  sourceLabel?: string
  downloadUrl?: string
  downloadLabel?: string
}
const examples = 'https://github.com/TencentCloud/CubeSandbox/tree/e0c1820ac2132df08bd4912e614486717275b956/examples/'
export const templateGuides: Readonly<Record<string, TemplateGuide>> = {
  'corevelos-claude-code': {
    title: 'Claude Code',
    description: 'Claude Code runs inside the MicroVM through the official Agent SDK, with native file/command tools, persistent sessions and an authenticated headless task API.',
    start: 'Download the integration, set COREVELOS_API_URL and a model-enabled project COREVELOS_API_KEY, then run node run.mjs create. Save a prompt in prompt.txt and run node run.mjs task prompt.txt, then status, events and export /workspace/result.txt result.txt. The private binding saves task IDs before dispatch; after a lost reply inspect the same ID before submitting new work. Corevelos models and normal sandbox/inference charges apply to your workspace billing account. Backend port 8670 requires the restricted preview traffic token and a separate backend Bearer key. Workspace: /workspace; private state: /var/lib/claude-code. Finish tasks before pause/checkpoint. Resume with the same binding; recover with corevelos-claude restart after confirming no active work. Independent agent forks, browser UI, external MCP and media inputs are unsupported. The native Agent SDK owns the tool loop; model responses are buffered before message events.',
    source: 'https://code.claude.com/docs/en/agent-sdk/overview', sourceLabel: 'Official Claude Agent SDK',
    downloadUrl: '/downloads/corevelos-claude-code.zip', downloadLabel: 'Download Claude Code integration',
  },
  'corevelos-hermes-agent': {
    title: 'Hermes Agent',
    description: 'Run hermes in the terminal to open its TUI and configure a provider with /setup. No API/dashboard secrets are needed for terminal use. Guest tools default to approval-off mode; authenticated headless API and dashboard integrations are also included.',
    start: 'Download the integration, set COREVELOS_API_URL and a project COREVELOS_API_KEY with model access enabled, then run node run.mjs create. It creates a restricted machine, saves a private binding and uses Corevelos platform models on your workspace billing account. HERMES_MODEL optionally selects an available model; external providers are optional. The launcher corevelos-hermes start requires HERMES_READY after authenticated checks (130-second timeout). Use hermes --cli chat --query-file /workspace/prompt.txt, or hermes --tui in the terminal. API: port 8642 with the preview traffic token and Hermes Bearer key. Dashboard: port 9119 through the included authenticated relay, then sign in as hermes. Files: /workspace; private state: /var/lib/hermes. Export with Files, pause to retain work, resume with the same binding. Recover with corevelos-hermes restart; reconcile unknown tasks before resubmitting. Independent agent forks require a fresh machine and credentials. Normal compute/storage and inference costs apply.',
    source: 'https://hermes-agent.nousresearch.com/docs',
    sourceLabel: 'Hermes documentation',
    downloadUrl: '/downloads/corevelos-hermes-agent.zip',
    downloadLabel: 'Download Hermes integration',
  },
  'corevelos-base': {
    title: 'Base',
    description: 'A general-purpose workspace for running code, commands, and files in an isolated MicroVM.',
    start: 'Create a machine with this template, then open its workspace. Use Commands or the terminal to run your tools, Files to upload and download files, and the code runner for Python cells. Pause the machine to preserve its state between sessions.',
  },
  'corevelos-docker': {
    title: 'Docker',
    description: 'Run nested containers and container-based build tools inside an isolated workspace.',
    start: 'Create a machine, then start Docker from its terminal:\n\nmkdir -p /tmp/cgroup && mount -t cgroup2 none /tmp/cgroup\ndockerd --storage-driver=vfs --data-root=/tmp/docker --iptables=false --exec-opt native.cgroupdriver=cgroupfs &\n\nUse the vfs storage driver. Port publishing with -p is unavailable with this configuration. Container images share the machine writable disk.',
  },
  'corevelos-chromium': {
    title: 'Chromium',
    description: 'Headless Chromium for browser automation, screenshots, and Chrome DevTools Protocol.',
    start: 'Create a machine, then use the terminal or Commands to launch Chromium:\n\nchromium --headless=new --no-sandbox --remote-debugging-address=0.0.0.0 --remote-debugging-port=9222 about:blank\n\nConnect your browser tools to port 9222 through an authenticated machine preview. Keep exposure restricted. Save screenshots to the workspace and download them from Files.',
  },
  'corevelos-t3code': {
    title: 'T3 Code',
    description: 'Self-hosted T3 Code v0.1.18 server (bundled web client on port 3773) with OpenCode, Codex CLI, Node.js 24 + pnpm and the corevelos-t3code helper. Create one machine per workspace — or fleets of independent machines and add each as an environment in the T3 Code desktop/app client.',
    start: 'T3 Code clients need a root-origin URL, so create the machine with public exposure (or keep it restricted and use T3 Connect). Your origin is https://3773-<sandbox-id>.<sandbox-domain>.\n\nStart the server from the terminal or Commands (idempotent; the API key stays in the process environment and is never written to disk):\nCOREVELOS_AI_API_KEY=cv_... COREVELOS_AI_BASE_URL=https://api.corevelos.com/api/v1/ai/v1 corevelos-t3code start\n\nWithout a key, T3 Code still starts and you can sign in to your own providers inside the app or with `opencode auth login`.\n\nMint a single-use pairing link:\ncorevelos-t3code pair --base-url https://3773-<sandbox-id>.<sandbox-domain>\n\nOpen the pairing URL in a browser for the T3 Code web UI, or paste it into the T3 Code desktop/mobile app (Settings → Environments → Add environment); the helper also prints a t3code:// app link. Pair each machine separately.\n\nPaths: workspace /workspace; T3 state /root/.t3 (SQLite state survives pause/resume and snapshots). Helper: corevelos-t3code start|pair|status|stop|logs. Restricted machines can use `t3 connect --for <email>` (T3 Connect outbound tunnel) instead of a public port. Path-prefixed preview URLs (/api/v1/preview/...) are not valid T3 base URLs. The embedded Chromium browser is unsupported in this root sandbox; use app preview ports for web apps instead.',
    source: 'https://github.com/pingdotgg/t3code',
    sourceLabel: 'Official T3 Code repository',
  },
  'corevelos-pi-agent': {
    title: 'Pi Agent',
    description: 'An interactive and headless coding workspace with Pi Agent preinstalled.',
    start: 'Create a machine and open its terminal. Supply your model provider credentials at runtime, then run pi for the interactive agent or pi --print --mode json for a headless task. Work in /workspace. Pi state under /root/.pi/agent and your workspace persist through pause and resume. No provider key is included in the template.',
  },
  'corevelos-codex-cli': {
    title: 'OpenAI Codex CLI',
    description: 'Interactive and headless coding-agent workspace with the native OpenAI Codex CLI, ripgrep, fd, git, bubblewrap, Python 3 + uv, and Node.js 24 LTS + pnpm.',
    start: 'Create a machine and open its terminal or Commands. Supply CODEX_API_KEY or OPENAI_API_KEY at runtime (no API keys or auth tokens are baked into the image).\n\nFor a custom OpenAI-compatible endpoint, run:\ncorevelos-codex-configure --base-url https://your-proxy.example.com/v1\n\nRecommended non-interactive run inside the MicroVM:\ncodex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json -C /workspace "Inspect the repository and run tests"\n\nWorkspace: /workspace. Codex configuration under $CODEX_HOME (/root/.codex) and /workspace persist across pause and resume.',
    source: 'https://github.com/openai/codex',
    sourceLabel: 'Official OpenAI Codex CLI',
  },
  'corevelos-desktop-cua': {
    title: 'Linux Desktop (Computer-Use)',
    description: 'Unified CPU-only Linux desktop MicroVM (TigerVNC Xvnc, Arc-Dark XFCE4, AT-SPI2, PulseAudio virtual mic, Opensky v0.9.0 + local Whisper, Browser Studio, /cua API, and Chrome CDP/LibreOffice/VS Code).',
    start: 'Create a machine (recommended 2 vCPU / 4 GiB for Opensky, or 1 vCPU / 2 GiB for parallel evals) and open the Desktop tab — or mint a signed preview URL for port 6080 (Studio/noVNC) or port 9222 (Chrome CDP).\n\nOpensky voice & text demo: set COREVELOS_DESKTOP_MODE=opensky to auto-launch Opensky v0.9.0 and warm local Whisper (127.0.0.1:8178), or click Opensky in the Desktop Studio toolbar. Toggle Mic in the browser toolbar to stream live voice into Opensky. Zero API keys or credentials are baked into the image — enter your own key in Opensky Setup, sign in with ChatGPT (Codex CLI is preinstalled), or pass runtime env vars.\n\nProgrammatic CUA, MCP & Back-Office Safety: drive screenshots, click/type/scroll/drag, AT-SPI2 accessibility trees, Chrome CDP (chrome-cdp on port 9222), and Opensky via /cua/* on port 6080 or the built-in Corevelos MCP desktop_* tools. Set COREVELOS_APPROVAL_POLICY=risky to require human approval in Browser Studio before risky actions and record a JSONL audit trail.\n\nWorkspace: /workspace; desktop user: user.',
    source: 'https://github.com/saadkamal/opensky',
    sourceLabel: 'Opensky documentation',
  },
  'corevelos-openhands': {
    title: 'OpenHands',
    description: 'OpenHands Agent Server and CLI inside the MicroVM. Connect an externally hosted Agent Canvas or use the authenticated host SDK.',
    start: 'Create through the API or SDK with independent, host-stored OH_SESSION_API_KEYS_0 and OH_SECRET_KEY values. Keep exposure restricted and enable autoPause. Then run /opt/openhands/server/bin/python /opt/openhands/launch-backend.py through Commands and wait for port 8000 /ready. No backend starts before credentials are injected.\n\nAgent Canvas is hosted outside the machine. Connect it through your authenticated same-origin relay; a browser cannot supply the restricted Cube traffic header on WebSocket handshakes.\n\nWorking directory: /workspace\nBackend state: /var/lib/openhands\nCLI: openhands --headless --override-with-envs -t "Your task" --json\n\nProvider keys belong in conversation settings or command-scoped CLI environment. Export files and git diff before pausing or terminating. Resume with the same OH_SECRET_KEY. Download the setup guide for the full request and authentication contract.',
    source: 'https://docs.openhands.dev/sdk/arch/agent-server',
    sourceLabel: 'Official OpenHands documentation',
    downloadUrl: '/downloads/corevelos-openhands.md',
    downloadLabel: 'Download OpenHands setup guide',
  },
  'corevelos-data-science': {
    title: 'Python Data Science / Code Interpreter',
    description: 'Analyze CSV files and create charts with pandas, NumPy, matplotlib, and scikit-learn. Python variables persist between cells.',
    start: 'Use the Python runner for individual cells, or run corevelos-data-science --input ./data.csv --stream on your client. Add --code-file ./analysis.py for your own analysis. Artifacts are exported before cleanup; --keep-sandbox and --sandbox-id retain and reuse state.\n\nIn the Python runner, start with:\n\nimport pandas as pd\nsales = pd.read_csv("/workspace/sales.csv")\nsales.head()\n\nSave charts under /workspace/output and download them from Files.',
    source: examples + 'openai-agents-code-interpreter',
  },
  'corevelos-swe-bench': {
    title: 'SWE-bench / mini-swe-agent',
    description: 'Production SWE-agent MicroVM with mini-swe-agent, uv, Python 3.12, pytest, ruff, rg, fd, tmux, writable /workspace for any repo, plus the prepared Django 4.0 /testbed benchmark (django__django-13447).',
    start: 'Run mini-swe-agent directly inside the VM on any repository in /workspace, or drive it from your laptop with corevelos-swe-agent.\n\nIn-VM autonomous run (supply OPENAI_API_KEY, ANTHROPIC_API_KEY, etc. at runtime — no key is baked into the image):\ncorevelos-swe-configure --model openai/gpt-4.1\ncorevelos-swe-run --repo https://github.com/org/repo.git --dir /workspace/repo --task "Fix the failing test and verify with pytest"\n\nInteractive terminal: run `mini -m openai/gpt-4.1 -t "Fix issue #42"` in /workspace or /testbed.\n\nPrepared SWE-bench benchmark:\nRepository: /testbed (django__django-13447)\nPython: /opt/miniconda3/envs/testbed/bin/python (on default PATH)\nClient runner: corevelos-swe-agent --instance django-13447.json --config swebench.yaml --output swe-results (or pass --repo and --task for any repo).',
    source: 'https://github.com/SWE-agent/mini-swe-agent',
    sourceLabel: 'Official mini-swe-agent',
  },
  'corevelos-rlvr-code': {
    title: 'RLVR Verifiable Code Judge',
    description: 'Ultra-fast, CPU-only, high-concurrency SandboxFusion code judge for GRPO / RLVR (veRL, PipelineRL, OpenAI/E2B tool calling) across 13 CPU languages with air-gapped zero-egress support.',
    start: 'Create a machine with this template (works with outbound internet disabled for zero-egress / air-gapped judging). SandboxFusion listens on port 8080 (`POST /run_code`, `POST /run_jupyter`, `GET /v1/ping`, `GET /health`).\n\nSupported CPU languages: python, pytest, cpp, rust, go, go_test, nodejs, typescript, jest, java, junit, bash, and sql. GPU runners (cuda, python_gpu) are explicitly disabled to fail fast on CPU-only nodes.\n\nPoint veRL `reward_model.sandbox_fusion.url` to your restricted port-8080 preview URL + `/run_code`, or smoke-test inside the VM:\ncurl -sS http://127.0.0.1:8080/run_code -H "Content-Type: application/json" -d \'{"language":"python","code":"print(2+2)"}\'\n\nIncludes the verl#4074 parallel stdin/syntax-error concurrency fix and safe per-request timeouts + memory_limit_MB clamping.',
    source: 'https://github.com/bytedance/SandboxFusion',
    sourceLabel: 'Official SandboxFusion',
  },
  'corevelos-langchain': {
    title: 'LangChain',
    description: 'A stateful Python workspace for LangChain, with remote Python and file tools. The agent and provider key stay on your client.',
    start: 'Run corevelos-langchain --input ./data.csv --question "Analyze this file and save a chart" --stream on your client. Python and file tools execute remotely. Artifacts are downloaded before cleanup. Use --keep-sandbox to retain a VM and --sandbox-id to reuse it.\n\nOptional sample: /workspace/sales.csv\nArtifacts: /workspace/output',
    source: examples + 'langchain-integration',
  },
  'corevelos-openai-agents': {
    title: 'OpenAI Agents SDK',
    description: 'An isolated Bash and Python workspace for Agents SDK shell tools. The agent loop runs on your client.',
    start: 'Run corevelos-openai-agent --input ./data.json --question "Inspect this file and save the results" on your client. Shell and file tools execute remotely. Artifacts under /workspace/output are downloaded before cleanup. Use --keep-sandbox or --sandbox-id for retention and reuse.\n\nUse --pause-resume to exercise state preservation. No agent starts automatically when you create this machine.',
    source: examples + 'openai-agents-example',
  },
}

export function templateGuide(template: Pick<TemplateSummary, 'source' | 'aliases' | 'name'>): TemplateGuide | undefined {
  if (template.source !== 'platform') return undefined
  return template.aliases.map(alias => templateGuides[alias]).find(Boolean) ??
    (template.name === 'Base' && template.aliases.length === 0 ? templateGuides['corevelos-base'] : undefined)
}

export function selectedTemplateGuide(templates: readonly TemplateSummary[], value: string): TemplateGuide | undefined {
  const selected = templates.find(template => template.status === 'READY' && (template.templateId === value || template.aliases.includes(value)))
  return selected ? templateGuide(selected) : undefined
}
