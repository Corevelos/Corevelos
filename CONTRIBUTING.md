# Contributing to Corevelos

Thank you for contributing to Corevelos! Every bug report, documentation fix, and pull request helps make self-hosted MicroVM infrastructure better for everyone.

## Local Development

```bash
# 1. Install dependencies (Node 22+ and pnpm 11+)
pnpm install

# 2. Start local PostgreSQL 17
docker compose -f compose.dev.yaml up -d

# 3. Run database migrations
pnpm --filter @corevelos/oss-api run migrate

# 4. Start API & Console in watch mode
pnpm run dev:api
pnpm run dev:console
```

## Running Tests

```bash
pnpm run test:ci
```

Please include a regression test for behavioral changes or bug fixes, and keep real secrets or customer data out of fixtures and logs (always use dummy credentials and mock upstreams in tests).

## Licensing & Developer Certificate of Origin (DCO)

All contributions to this repository are licensed under the **Apache License 2.0**.

To certify that you have the right to submit your contribution under Apache 2.0, please sign off your commits using Git's `-s` flag (Developer Certificate of Origin 1.1):

```bash
git commit -s -m "fix(sandboxes): handle paused state on rollback"
```

This appends `Signed-off-by: Your Name <you@example.com>` to your commit message.

## Maintainer Pre-Push Hook

For maintainer checkouts of the canonical repository, enable the destination safety hook:

```bash
git config --local core.hooksPath .githooks
```

Fork contributors can leave this hook disabled.
