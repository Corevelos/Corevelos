# `corevelos-rlvr-code` — Multi-Language Verifiable Code Judge (GRPO / RLVR)

CPU-only, high-concurrency, zero-egress-ready MicroVM template compatible with:
- **veRL** (`reward_model.sandbox_fusion.url="https://<sandbox-8080-url>/run_code"`)
- **PipelineRL** and custom GRPO / RLVR verifiers
- **OpenAI / E2B** code execution tool calling

## Ports & Services
- `:49983` — CubeSandbox `envd` (`GET /health` -> `204`, `/init`, file & command APIs)
- `:8080` — SandboxFusion FastAPI/Uvicorn server (`POST /run_code`, `POST /run_jupyter`, `GET /v1/ping`, `GET /health`)

## Supported CPU Languages (13)
`python`, `pytest`, `cpp`, `rust`, `go`, `go_test`, `nodejs`, `typescript`, `jest`, `java`, `junit`, `bash`, `sql`

GPU runners (`cuda`, `python_gpu`) are explicitly disabled and fail fast (<10 ms) with a clear CPU-only error instead of hanging.

## Hardening Included
- **verl#4074 concurrency fix:** replaces blocking/broken `p.stdin.flush()` with bounded `drain()`/`is_closing()`/`wait_closed()` and capped concurrent pipe readers so parallel requests with syntax errors and large stdin never raise `WriteUnixTransport closed=True`.
- **Safe resource limits:** per-request `compile_timeout`, `run_timeout`, and safely clamped `memory_limit_MB` (`RLIMIT_AS`/`RLIMIT_DATA`) plus process-group SIGKILL cleanup on timeout.
- **Air-gapped / zero-egress ready:** Go module cache (`GOPROXY=off`, `GOSUMDB=off`, `GOTOOLCHAIN=local`), Node/Jest/Babel `node_modules` (`npm_config_offline=true`), JUnit JARs, NLTK corpora, and CPU-only scientific Python + PyTorch (`torch+cpu`) are all pre-baked into the image.

## Verification
```bash
/opt/corevelos/rlvr-code/verify-rlvr.py
```
