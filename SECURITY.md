# Security Policy

Corevelos takes the security of its open-source software and hosted service seriously. We welcome coordinated disclosure from security researchers and users.

## Reporting a Vulnerability

Please report suspected vulnerabilities **privately**:

1. **Preferred:** Use **Security → Report a vulnerability** on GitHub to open a private GitHub Security Advisory in this repository.
2. **Alternative:** Email **security@corevelos.com** (if GitHub private reporting is unavailable).

Do **not** open public GitHub issues, discussions, or pull requests for suspected security vulnerabilities. Public issues are for general questions, feature requests, and non-security bugs.

Please include as much of the following as you can:

- Affected component, version, commit SHA, or URL
- Security impact and realistic attack scenario
- Minimal reproduction steps using dummy credentials or test data
- Any suggested fix or mitigation (optional)

Do not include real customer data, live access tokens, or secrets in your report or proof-of-concept. Use dummy credentials and test accounts.

## Scope

This policy covers:

- The open-source control plane, console, and packages in `Corevelos/Corevelos`.
- The **Corevelos hosted service** at `https://corevelos.com` and its service subdomains (including `api.corevelos.com`, `app.corevelos.com`, and `*.sandbox.corevelos.com`) when the issue relates to the public service surface or code shared with this repository. Reports about the hosted service are welcome through the same private channels.
- For vulnerabilities in the MicroVM runtime itself (`Corevelos/Corevelos-runtime`), report privately in that repository so the runtime maintainers can triage them.

Out of scope for this policy:

- Social engineering or phishing against staff or customers
- Volumetric denial-of-service or traffic-flooding attacks
- Vulnerabilities in third-party services or dependencies that are already publicly disclosed and fixed upstream (please report those upstream first)
- Findings that require access to another user's account or data, or that rely on physical access to a device
- Automated scanner output without a demonstrated, reproducible impact

## Supported Versions

Corevelos is pre-1.0 open-source software. Security fixes are released on the `main` branch and in the latest tagged release on GitHub. Older tags are not maintained; users should upgrade to the latest release.

## Response Process and SLA

We are a small team and respond on a best-effort basis:

| Stage | Target |
| --- | --- |
| Initial acknowledgement | Within **3 business days** |
| Initial triage and severity assessment | Within **7 business days** |
| Fix or mitigation for **critical / high** issues | Target **90 days** after triage |
| Fix for **moderate / low** issues | Next suitable release |

If a report is declined as out of scope or as a duplicate, we will explain why where possible.

## Coordinated Disclosure

We follow coordinated vulnerability disclosure:

- Please give us a reasonable window to investigate and release a fix before public disclosure. We prefer **90 days** from the initial report, or sooner if a fix is released.
- We will keep you updated on progress and coordinate the disclosure date with you.
- If a vulnerability is being actively exploited or affects user safety, tell us immediately; we may accelerate disclosure or mitigation.
- With your consent, we will credit you in the release notes or GitHub Security Advisory. You may also publish your own write-up after the coordinated disclosure date.

## Safe Harbor

We will not pursue legal action or ask law enforcement to investigate security research conducted in good faith under this policy, provided you:

- Do not access, modify, exfiltrate, or retain data belonging to other users or the service
- Do not introduce malware, persist access, or pivot into other systems
- Do not degrade or disrupt the service, run destructive tests, or perform denials of service
- Do not use social engineering, spam, or physical intrusion
- Report the issue promptly and keep it confidential until coordinated disclosure

## Bug Bounty

Corevelos does not currently operate a paid bug bounty program. We gratefully acknowledge responsible reports and credit reporters where possible.

## Verifying Releases and Container Images

Published container images are built by GitHub Actions from this repository. A separate, isolated reusable workflow (` .github/workflows/attest-sign-image.yml` ) — which has no access to build steps — then, **strictly against the immutable image digest** (`sha256:...`, never a mutable tag):

- generates a **CycloneDX SBOM** and publishes it as a signed workflow artifact (`sbom.cdx.json` + `sbom.cdx.json.bundle`);
- attests **SLSA build provenance** (GitHub artifact attestation, SLSA provenance v1 predicate);
- attests the **CycloneDX SBOM** to the image; and
- signs the image digest and SBOM blob with **Sigstore Cosign keyless** signing, recorded in the public Rekor transparency log.

Resolve the digest first (never trust a tag alone):

```bash
docker buildx imagetools inspect ghcr.io/corevelos/corevelos:latest
# or: gh api /user/packages/container/corevelos/versions --jq '.[0].name'
```

### Verify the Cosign keyless signature

```bash
cosign verify \
  --certificate-identity-regexp='^https://github\.com/Corevelos/Corevelos/\.github/workflows/.*$' \
  --certificate-oidc-issuer='https://token.actions.githubusercontent.com' \
  ghcr.io/corevelos/corevelos@sha256:<digest>
```

Template images are signed and attested the same way:
`ghcr.io/corevelos/templates/<slug>@sha256:<digest>`.

### Verify SLSA provenance and SBOM attestations

Requires GitHub CLI 2.50+:

```bash
gh attestation verify oci://ghcr.io/corevelos/corevelos@sha256:<digest> \
  --repo Corevelos/Corevelos

gh attestation verify oci://ghcr.io/corevelos/corevelos@sha256:<digest> \
  --repo Corevelos/Corevelos \
  --predicate-type https://cyclonedx.org/bom
```

Template images use the same commands with
`oci://ghcr.io/corevelos/templates/<slug>@sha256:<digest>`.

### Verify a downloaded SBOM artifact

Download `sbom.cdx.json` and `sbom.cdx.json.bundle` from the workflow run
(`attest-sign` / `template-sbom-<slug>` artifact), then:

```bash
cosign verify-blob \
  --bundle sbom.cdx.json.bundle \
  --certificate-identity-regexp='^https://github\.com/Corevelos/Corevelos/\.github/workflows/.*$' \
  --certificate-oidc-issuer='https://token.actions.githubusercontent.com' \
  sbom.cdx.json
```

These verification guarantees apply to the open-source `Corevelos/Corevelos`
build workflow and its published images only.
