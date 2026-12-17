# Corevelos Desktop CUA Driver, Agent Adapters & 8-Task Eval Suite

Zero-dependency Python tooling for driving and evaluating `corevelos-desktop-cua`
across all 6 computer-use workloads.

## Files

- `desktop_client.py`
  - `DesktopClient`: Direct HTTP client for the guest `/cua/*` API (screenshots, mouse/keyboard/drag/scroll, AT-SPI2 trees, approval gate, audit log, Opensky control, resolution resize, soft reset).
  - `OpenAIComputerAdapter`: Drop-in adapter implementing OpenAI Agents SDK's `AsyncComputer` contract (`environment = "linux"`, `dimensions`, `screenshot`, `click`, `double_click`, `scroll`, `type`, `wait`, `move`, `keypress`, `drag`).
  - `CorevelosDesktopSandbox`: Full Corevelos API lifecycle manager (create restricted KVM MicroVM, mint signed port-6080 preview URL, run commands, pause/resume, CoW snapshot, rollback, fork, kill).
- `eval_suite.py`
  - 8 real, deterministic, **state-graded** desktop tasks (GUI editor file save, Calculator math, Chrome multi-field web portal, LibreOffice Calc formula calculation, Back-Office risky-action approval gate & JSONL audit log, multi-window clipboard transfer, Opensky v0.9.0 CLI + AT-SPI2 controls, and GUI regression proof bundle).
  - Chaos & lifecycle battery (`--chaos`): mid-task crash & recovery, mid-task pause/resume state preservation, and 3x snapshot reset repeatability.

## Running

```bash
# Local OCI verification (parallel 4x desktops + chaos proofs)
python3 templates/desktop-cua/suite/eval_suite.py \
  --backend docker --image corevelos/desktop-cua:dev \
  --concurrency 4 --chaos --out /tmp/desktop-eval-docker.json

# Live Corevelos KVM MicroVMs (parallel 8x desktops + real CoW snapshot rollback & pause/resume)
export COREVELOS_API_URL="https://api.corevelos.com"
export COREVELOS_API_KEY="cv_..."
python3 templates/desktop-cua/suite/eval_suite.py \
  --backend corevelos --template corevelos-desktop-cua \
  --concurrency 8 --chaos --out /tmp/desktop-eval-kvm.json
```
