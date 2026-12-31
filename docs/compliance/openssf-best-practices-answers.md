# OpenSSF Best Practices Badge — Pre-filled Answers (`Corevelos/Corevelos`)

**Project:** Corevelos (`https://github.com/Corevelos/Corevelos`)
**Scope:** This document and all answers below cover **only the open-source repository `Corevelos/Corevelos` and its published artifacts** (source, npm/workspace packages, GHCR container images, template images). They do **not** describe or attest the hosted service or any private repository.
**Badge target:** OpenSSF Best Practices **Passing** (and reference for OpenSSF Baseline **Level 1**).
**Answers prepared:** 2026-12-31 against `main` commit `1765ba5` + the work in this change set.
**How to use:** At `https://www.bestpractices.dev/en/projects/new`, register `https://github.com/Corevelos/Corevelos` (license Apache-2.0) and copy the *Answer* / *Justification* columns. Items marked **`[FOUNDER CONFIRM]`** require your personal confirmation or a GitHub setting; everything else is verifiable from the repository.

> Do not claim these answers for `corevelos.com` or the hosted Corevelos Cloud service. Those have separate scope and are not covered by this repository's badges or attestations.

---

## A. OpenSSF Best Practices — Passing criteria

Legend: **Met** = verifiable from repo/CI. **Met (founder confirm)** = technical evidence exists, but the form asks for an attestation or setting only you can confirm. **N/A** = not applicable per criterion definition.

### A1. Basics

| Criterion key | Requirement (short) | Answer | Evidence / justification |
| --- | --- | --- | --- |
| `description_good` | Website succinctly says what the software does | **Met** | `README.md` hero: "Sandboxes For Running AI Agents And Apps & Full-stack Cloud PaaS ... Self-hosted, hardware-isolated Linux MicroVM sandboxes ...". GitHub About description and `package.json` `description` match. URL: `https://github.com/Corevelos/Corevelos` |
| `interact` | How to obtain, give feedback, contribute | **Met** | `README.md` (Install/SDK quickstart/self-host), `CONTRIBUTING.md` (issues + PR process), GitHub Issues enabled and issue templates in `.github/ISSUE_TEMPLATE/`. |
| `contribution` | Explain contribution process | **Met** | `CONTRIBUTING.md`: local setup, test command, DCO `-s` requirement, PR checklist; `.github/PULL_REQUEST_TEMPLATE.md`; `CODE_OF_CONDUCT.md`. |
| `floss_license` | Released as FLOSS | **Met** | Apache License 2.0, `LICENSE` (top-level), `NOTICE`, `package.json` `"license": "Apache-2.0"`, all workspace `package.json` files Apache-2.0. |
| `license_location` | License in standard location | **Met** | `https://github.com/Corevelos/Corevelos/blob/main/LICENSE`. |
| `documentation_basics` | Basic documentation | **Met** | `README.md`, `docs/self-hosting.md`, `docs/architecture.md`, `docs/mcp-and-api-keys.md`, `docs/hosting.md`, `docs/velos-agent.md`, `docs/previews-and-lifecycle.md`, `docs/parallel-evals.md`, `templates/README.md`, `benchmarks/README.md`. |
| `documentation_interface` | Reference docs for external interface (inputs/outputs) | **Met** | REST contract in `packages/contract/src/*` (Zod schemas + TypeScript types) and OpenAPI served at `/openapi.json` (`packages/control-plane/src/plugins/openapi.ts`); MCP tool reference in `docs/mcp-and-api-keys.md`; CLI/config in `docs/self-hosting.md` and `.env.example`. |
| `sites_https` | Project sites use HTTPS/TLS | **Met** | `https://github.com/Corevelos/Corevelos`, `https://corevelos.com`, `https://corevelos.com/docs` all use HTTPS. Only `http://localhost` / loopback development URLs appear in documentation. |
| `discussion` | Searchable, URL-addressable public discussion | **Met** | GitHub Issues (`.github/ISSUE_TEMPLATE/bug_report.yml`, `feature_request.yml`) and Pull Requests; both are searchable, addressable by URL, and require no client-side install. `[FOUNDER CONFIRM]` ensure GitHub Issues and Discussions (if desired) are enabled in repo settings. |
| `maintained` | Project is maintained | **Met** | Active commit history through 2026-12-31 (recent commits: `1765ba5`, `d1fbc47`, `7c6841d`, `bb306af`, `01e0e8d`); Dependabot and CI keep dependencies current. |

### A2. Change Control

| Criterion key | Requirement (short) | Answer | Evidence / justification |
| --- | --- | --- | --- |
| `repo_public` | Publicly readable VCS with URL | **Met** | `https://github.com/Corevelos/Corevelos` (public, Apache-2.0). |
| `repo_track` | Tracks what/who/when | **Met** | Git history on GitHub with signed-off commits (DCO), authors and timestamps. |
| `repo_interim` | Interim versions between releases for review | **Met** | Public `main` branch with continuous commits and PRs; tags only at releases (`v0.1.0`). |
| `version_unique` | Unique version identifier per release | **Met** | SemVer tags (`v0.1.0`), `package.json` version `0.1.0`, container tags (semver + `sha-<short>`), OCI `org.opencontainers.image.revision` label. |
| `release_notes` | Human-readable release notes per release | **Met** | `CHANGELOG.md` with structured `[0.1.0] - 2026-12-08` section (Added/Fixed/Security style); GitHub Releases should be created from it (founder step). |
| `release_notes_vulns` | Identify publicly known runtime vulns fixed in release | **N/A** | No CVE-assigned vulnerability has been fixed in the project's releases to date (`v0.1.0` is the initial release). Future releases will list fixed CVEs/security advisories in `CHANGELOG.md` and GitHub Release notes. |

### A3. Reporting

| Criterion key | Requirement (short) | Answer | Evidence / justification |
| --- | --- | --- | --- |
| `report_process` | Process for bug reports | **Met** | GitHub Issues with bug-report template (`.github/ISSUE_TEMPLATE/bug_report.yml`); documented in `CONTRIBUTING.md` and `SECURITY.md` (public issues for non-security bugs). |
| `report_responses` | Acknowledge majority of bug reports (last 2–12 months) | **Met (founder confirm)** | `[FOUNDER CONFIRM]` confirm there are no long-unanswered public bug reports in GitHub Issues (GitHub issue history is public evidence). |
| `report_archive` | Public archive of reports/responses | **Met** | GitHub Issues + Pull Requests archive, publicly searchable. |
| `vulnerability_report_process` | Publish vulnerability reporting process on project site | **Met** | `SECURITY.md` linked from README "Contributing, Security & License" section; states private GitHub Security Advisory + `security@corevelos.com`, scope, SLA, coordinated disclosure. |
| `vulnerability_report_private` | Private reporting instructions | **Met** | `SECURITY.md` → **Security → Report a vulnerability** (GitHub private vulnerability reporting) and email `security@corevelos.com`. `[FOUNDER CONFIRM]` enable GitHub private vulnerability reporting in repo Settings (HUMAN_ACTIONS §0) and verify the mailbox. |
| `vulnerability_report_response` | Initial response ≤14 days (last 6 months) | **Met (founder confirm)** | `SECURITY.md` commits to acknowledgement within **3 business days** and triage within **7 business days**. `[FOUNDER CONFIRM]` no report has exceeded 14 days; if none received, mark N/A per form guidance. |

### A4. Quality

| Criterion key | Requirement (short) | Answer | Evidence / justification |
| --- | --- | --- | --- |
| `build` | Working automated build system from source | **Met** | `package.json` scripts (`pnpm run build`), `pnpm-lock.yaml`, Node 22+ (`.node-version`), `Dockerfile`. CI workflow `.github/workflows/ci.yml` runs `pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm run build`, tests, and a Docker build smoke. |
| `test` | Automated FLOSS test suite, publicly documented how to run | **Met** | Node test runner suites (69 `*.test.ts` files in `apps/api/test`, `apps/console/test`, `packages/*/test`), `CONTRIBUTING.md` and `README.md` document `pnpm run test:ci`; CI runs the suite against PostgreSQL 17 on every push/PR. |
| `test_policy` | Policy that major new functionality adds tests | **Met** | `CONTRIBUTING.md`: "Please include a regression test for behavioral changes or bug fixes"; enforced by PR checklist (`.github/PULL_REQUEST_TEMPLATE.md`). |
| `tests_are_added` | Evidence test policy adhered to recently | **Met** | Recent commits add tests alongside features/fixes, e.g. `01e0e8d` added `apps/api/test/bulkSandboxActions.test.ts` (+128 lines), `apps/console/test/machine-overview.test.ts` (+167), `bb306af` added `apps/console/test/fleet-filter.test.ts`; `7d5743a` added `apps/api/test/idleTimeoutFallback.test.ts`. |
| `warnings` | Compiler warning flags / safe language mode / linter | **Met** | TypeScript `strict: true`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noEmitOnError` in `tsconfig.base.json`; typecheck runs in CI. Native helper compiled in `Dockerfile` with `cc -O2 -Wall -Wextra -Werror`. `actionlint` validates workflows. |
| `warnings_fixed` | Address warnings | **Met** | `noEmitOnError: true` and `pnpm run typecheck` passes cleanly (verified 2026-12-31); `-Werror` makes native warnings fatal. CI fails on any TypeScript error. |

### A5. Security

| Criterion key | Requirement (short) | Answer | Evidence / justification |
| --- | --- | --- | --- |
| `know_secure_design` | At least one primary developer knows secure design | **Met (founder confirm)** | `[FOUNDER CONFIRM]` self-attestation required by the form. Supporting project practice: threat-oriented design notes in `docs/architecture.md`, `docs/previews-and-lifecycle.md`, `docs/mcp-and-api-keys.md`, strict validation via Zod contracts, tenant/ownership checks, timing-safe secret comparisons (`timingSafeEqual`), and CSP/header hardening in the API. |
| `know_common_errors` | Knows common error classes and mitigations | **Met (founder confirm)** | `[FOUNDER CONFIRM]` self-attestation. Evidence of mitigations in code: SQL parameterization via `pg` placeholders, Zod input validation, `timingSafeEqual` for secrets, scrypt password hashing, secure random tokens, webhook URL allowlist/SSRF protections, no `eval`/dynamic `Function` in application source. |
| `crypto_published` | Only expert-reviewed public crypto protocols/algorithms | **Met** | Node `crypto` standard primitives: scrypt (RFC 7914), HMAC-SHA-256, AES-256-GCM, SHA-256, TLS 1.2+ via Node HTTPS. No custom crypto algorithms. |
| `crypto_floss` | Crypto functionality implementable with FLOSS | **Met** | Uses Node.js built-in OpenSSL-backed `node:crypto` (OpenSSL, Apache-2.0-style) and standard web TLS; no proprietary crypto dependency. |
| `crypto_keylength` | Default keylengths meet NIST minimum through 2030; smaller configurable off | **Met** | Scrypt default N=2^14, r=8, p=1 with 16-byte random salt and 64-byte derived key (`apps/api/src/localAuthPlugin.ts`); HMAC-SHA-256 keyed tokens; 32-byte random tokens (`randomBytes(32)`); AES-256-GCM where used; TLS terminated with modern ciphers. No API exposes weaker key-size configuration. |
| `crypto_working` | No broken algorithms / inappropriate modes by default | **Met** | No MD4/RC4/DES/dual_EC_DRBG. Two intentional non-security uses are documented: (1) `createHash('md5')` only for the S3 `Content-MD5` request header required by the S3 DeleteObjects protocol (`packages/control-plane/src/databases/s3Cleanup.ts`); (2) `createHash('sha1')` only for deterministic UUIDv5-style record identifiers (`packages/control-plane/src/hosting/service.ts`), not for authentication or integrity. Authentication/integrity uses SHA-256/HMAC/AES-GCM/scrypt. |
| `crypto_password_storage` | Passwords stored as iterated salted hashes | **Met** | `apps/api/src/localAuthPlugin.ts`: `crypto.scrypt(password, randomBytes(16), 64)` stored with per-user salt; verification uses `timingSafeEqual`. |
| `crypto_random` | CSPRNG for keys/nonces | **Met** | Security tokens/keys/salts use `crypto.randomBytes` / `crypto.randomUUID` (e.g. `localAuthPlugin.ts`, `hosting/service.ts`, token stores). `Math.random` appears only for non-security UI names, retry jitter, and PTY keepalive jitter (`packages/console-core/src/lib/...`). |
| `delivery_mitm` | Delivery counters MITM (HTTPS/SSH) | **Met** | Source and releases via HTTPS GitHub/GHCR; `README` quickstarts use HTTPS for hosted endpoints; `SECURITY.md` and docs use HTTPS URLs. Container images are published to `ghcr.io` over HTTPS with digest references. |
| `delivery_unsigned` | No hash retrieved over HTTP and used unverified | **Met** | Release/template downloads use HTTPS and verify pinned SHA-256 values (e.g. `ARG WEBSOCAT_SHA256`, `OPENCODE_SHA256`, `CODEX_SHA256` in `templates/*/Dockerfile`; `hosting-websockets.whl` uses a pinned SHA-256 in the private image build). No SHA fetched over HTTP. |
| `vulnerabilities_fixed_60_days` | No unpatched medium+ publicly known >60 days | **Met** | `pnpm audit --prod` reports **No known vulnerabilities found** after the dependency overrides update (glob 15.0.20, tar 8.2.3; verified 2026-12-31). Dependabot (`.github/dependabot.yml`) opens grouped weekly updates and security PRs. |
| `no_leaked_credentials` | Public repo has no valid private credentials | **Met** | Gitleaks v8.30.1 baseline scan found only confirmed dummy test fixtures in `apps/api/test/` (a Stripe-style test token literal, test cube key, idempotency keys, test env secrets); all were triaged as non-secrets. `.gitleaks.toml` now allowlists those test paths + the private dummy Stripe-style literal so `gitleaks dir` and `gitleaks git` pass cleanly, and `.github/workflows/security-secrets.yml` runs the pinned Gitleaks CLI on PRs, main pushes and weekly. No tracked `.env` or real secrets; `.gitignore` excludes `.env*` except `.env.example`. |

### A6. Analysis

| Criterion key | Requirement (short) | Answer | Evidence / justification |
| --- | --- | --- | --- |
| `static_analysis` | Static analysis tool applied before major release | **Met** | GitHub CodeQL workflow (`.github/workflows/codeql.yml`) for `javascript-typescript` and `python` with pinned `github/codeql-action` SHA; runs on push, PRs, and weekly. Also strict `tsc` typecheck and `actionlint` in CI. |
| `static_analysis_fixed` | Fix medium+ exploitable SAST findings timely | **Met** | No open CodeQL/static-analysis findings are known at the time of writing; results are published to GitHub Code Scanning on the public repo and triaged via GitHub Security Advisories/issues. Workflow exists and will block/flag on future findings. `[FOUNDER CONFIRM]` after first CodeQL run, confirm zero open medium+ alerts. |
| `dynamic_analysis_fixed` | Fix medium+ exploitable dynamic-analysis findings timely | **N/A** | No dynamic-analysis tooling (fuzzing/DAST) is currently applied, and no medium+ dynamic-analysis findings have been reported. Per criterion `na_allowed: true`, mark N/A; add a fuzzing/DAST program as future hardening. |

---

## B. OpenSSF Baseline — Level 1 controls (OSPS Baseline)

Source: OpenSSF OSPS Baseline (2026-08-28), Level 1 controls. **Status:** Met / Met by config (verify) / Partial / Open.

| Control | Status | Evidence / notes |
| --- | --- | --- |
| OSPS-AC-01.01 — MFA for sensitive repo actions | **Met by config (verify)** | GitHub org/repo owner account MFA required. `[FOUNDER CONFIRM]` enable "Require two-factor authentication" in the `Corevelos` GitHub organization settings. |
| OSPS-AC-02.01 — Lowest privileges by default for new collaborators | **Met by config (verify)** | GitHub default repository role for org members is Read; no broad write teams. `[FOUNDER CONFIRM]` confirm org base permissions = Read. |
| OSPS-AC-03.01 — Prevent direct commits to primary branch | **Met by config (verify)** | `[FOUNDER CONFIRM]` enable branch protection/ruleset on `main` requiring PRs (HUMAN_ACTIONS §1.1). Workflow/config work is complete. |
| OSPS-AC-03.02 — Prevent primary branch deletion | **Met by config (verify)** | `[FOUNDER CONFIRM]` same ruleset: block deletions + force pushes. |
| OSPS-BR-01.01 — Sanitize untrusted CI metadata | **Met** | Workflows pass `${{ }}` values via `env:` and quote shell variables; no direct `${{ }}` interpolation in `run:` scripts after commit `d1fbc47`; workflow dispatch inputs read via `env:` in Python `discover` job with validation (`templates.yml`). `actionlint` passes. |
| OSPS-BR-01.03 — Prevent privileged credential access to untrusted code snapshots | **Partial** | Fork PRs receive read-only tokens and no repository secrets; pull-request build jobs have `persist-credentials: false` and never run login/push/attest steps (`should_push=false` on PR). Remaining hardening: split PR template validation into a read-only workflow so write job permissions (`packages/id-token/attestations`) are not attached to `pull_request` events. Tracked in HUMAN_ACTIONS/next steps. |
| OSPS-BR-03.01 — Official channels use encrypted transport | **Met** | GitHub repo, GitHub Issues/PRs, `corevelos.com`, GHCR all HTTPS-only; SECURITY.md uses HTTPS. |
| OSPS-BR-03.02 — Official distribution channels authenticated (TLS) | **Met** | GHCR HTTPS + digest-tagged images; source archives and releases over GitHub HTTPS; `ghcr.io` login over HTTPS. |
| OSPS-BR-07.01 — Prevent unencrypted secrets in VCS | **Met** | `.gitignore` (`.env`, `.env.*`, `!.env.example`); Gitleaks scan found only dummy fixtures; no keys/pem/certs tracked; SECURITY/CONTRIBUTING instruct dummy credentials. |
| OSPS-DO-01.01 — User guides for all basic functionality | **Met** | `README.md`, `docs/self-hosting.md`, `docs/hosting.md`, `docs/mcp-and-api-keys.md`, `docs/velos-agent.md`, `templates/README.md`. |
| OSPS-DO-02.01 — Guide for reporting defects | **Met** | `.github/ISSUE_TEMPLATE/` bug/feature forms; `CONTRIBUTING.md`; `SECURITY.md` for security issues. |
| OSPS-GV-02.01 — Public discussion mechanisms | **Met** | GitHub Issues and Pull Requests (public, searchable, URL-addressable). |
| OSPS-GV-03.01 — Explain contribution process | **Met** | `CONTRIBUTING.md` + `.github/PULL_REQUEST_TEMPLATE.md`. |
| OSPS-LE-02.01 — Source license meets OSI/FSF definition | **Met** | Apache-2.0 (`LICENSE`). |
| OSPS-LE-02.02 — Released assets license meets OSI/FSF | **Met** | Container images label `org.opencontainers.image.licenses=Apache-2.0` (`release-image.yml`, `templates.yml`); source releases include `LICENSE`/`NOTICE`. |
| OSPS-LE-03.01 — License maintained in LICENSE file | **Met** | `LICENSE` at repo root. |
| OSPS-LE-03.02 — Released assets include license | **Met** | Root `Dockerfile` copies `LICENSE` and `NOTICE` into `/app` in the runtime image and sets `org.opencontainers.image.licenses="Apache-2.0"`; `release-image.yml` and `templates.yml` also set the OCI license label on every published image. |
| OSPS-QA-01.01 — Publicly readable repo at static URL | **Met** | `https://github.com/Corevelos/Corevelos`. |
| OSPS-QA-01.02 — Public change record (who/when) | **Met** | Public Git history + DCO sign-offs. |
| OSPS-QA-02.01 — Dependency list accounts for direct deps | **Met** | `package.json` workspaces + `pnpm-lock.yaml` (frozen install in CI). |
| OSPS-QA-04.01 — List of codebases in multi-repo project | **Met** | `README.md` "Ecosystem & Documentation" table lists Corevelos Runtime, TypeScript/Python SDKs, CLI, MCP bridge, and skills repositories; `SECURITY.md` scopes `Corevelos/Corevelos-runtime` separately. |
| OSPS-QA-05.01 — No generated executable artifacts in VCS | **Met** | No compiled/ELF artifacts tracked (`git ls-files` check); `dist/`, `node_modules/`, `*.tsbuildinfo` ignored; only source scripts and text assets tracked. |
| OSPS-QA-05.02 — No unreviewable binary artifacts in VCS | **Met** | Tracked binaries limited to small PNG/SVG/WEBP brand assets, benchmark charts (SVG) and docs images; no opaque binaries/compiled blobs. |
| OSPS-VM-02.01 — Security contacts in documentation | **Met** | `SECURITY.md` (`security@corevelos.com` + GitHub private advisory). `[FOUNDER CONFIRM]` mailbox exists and is monitored. |

### Known gaps / next steps for Baseline Levels 2–3 (not claimed at Level 1)

- Formal security assessment / threat model document per release (OSPS-SA-03.01) — not yet produced; note existing design docs and review notes as partial inputs.
- SBOM per compiled release asset (OSPS-QA-02.02) and VEX documents (OSPS-VM-04.02) — not yet generated/committed.
- Branch protection, MFA, and non-author review enforcement (OSPS-AC-*, OSPS-QA-07.01) — code/config prep done; founder must enable in GitHub settings (HUMAN_ACTIONS §1.1).
- Formal dependency/SAST remediation threshold policy (OSPS-VM-05/06) — partially covered by CI gates + SECURITY.md; expand in `SECURITY.md`/`CONTRIBUTING.md` in a follow-up.
- `OSPS-BR-01.03` PR permission isolation — split `templates.yml` PR trigger into a read-only validation workflow.

---

## C. Commands used to verify this document (2026-12-31)

```bash
# From Corevelos/Corevelos
pnpm run check:boundary
pnpm run check:licenses
pnpm run typecheck
pnpm run test            # against isolated Postgres 17
pnpm audit --prod        # -> "No known vulnerabilities found"
actionlint .github/workflows/*.yml
gitleaks git . --redact  # -> 9 findings, all confirmed dummy test fixtures
```
