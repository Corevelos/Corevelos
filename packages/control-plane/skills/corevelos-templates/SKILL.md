---
name: corevelos-templates
description: Build, customize or repair reusable Corevelos sandbox templates and images for any workload. Use when the user wants a saved environment they can launch again, even without saying template. Running an app or checkpointing a live session uses corevelos-runtime or corevelos-state.
---

# Engineer the requested environment

## Plan the environment

Treat the request as an engineering problem, not a lookup in a recipe catalog.
Derive the environment from the user's intended workload. No language, framework,
package manager, service or dependency is a default merely because it appeared
in a previous task. An unfamiliar stack needs research and a small capability
probe; the absence of an existing recipe is not a reason to stop.

A brief workload request delegates routine design choices to you. Infer a useful
minimal environment, state material assumptions, and proceed; the user need not
know the platform's build mechanics or supply a detailed installation prompt.

Load `corevelos_get_template_build_guide` for the deployment's actual build paths
and capture capabilities. Read [references/design.md](references/design.md) when
selecting or revising the environment's dependency/build plan. Read
[references/advanced.md](references/advanced.md) when substantial artifacts,
state, native interfaces or lifecycle integration are involved. These references
are engineering methods, not supported-stack lists; load only what applies.

Establish what must be preinstalled, what runs at startup, what users supply later,
and what a fresh sandbox must demonstrably do. Research official documentation,
release metadata, dependency manifests and source for the chosen versions. Resolve
uncertainties with focused probes before committing to expensive installation.
Record the evidence that supports consequential choices before treating them as
established. A remembered package name or a successful resolver is not a
compatibility check. Resolve dependencies once and retain exact reproducible inputs.
Turn the resulting design into a reproducible build, not just a proposed recipe.
Installing missing tools in a verification VM does not repair the saved template.

Choose resources, artifacts, phase deadlines and verification from this request's
dependency graph and measured conditions. Include transient download/extraction/
compilation needs, not just final installed size. Reuse verified work when its
inputs match. Adapt the plan when new evidence changes a decision; preserve the
user's requested outcome instead of silently reducing it to an easier template.

## Build and preserve progress

For native capture, use a separate clean build VM with
`metadata: {"corevelos.templateBuild":"true"}`, `exposure: "restricted"`,
`autoPause: false` and a finite lifetime. Never capture your own agent VM, which
contains credentials and user history. Host operator credentials and builder
files are not available inside your guest; use the supported MCP capture path.
A compatible prepared OCI image is another build path when appropriate.

Keep a reproducible install/verify recipe and a non-secret checkpoint under
`/workspace/template-build/<task>/`, recording decisions and sources, versions,
source VM, template/build IDs, process IDs, phase budgets, results and cleanup.
Save IDs after each admitted mutation. Continue actual build work within the
plan; a checkpoint or recipe alone is not a completed template. Do not Git commit
or push without the human's explicit authorization for that separate action.

For installs exceeding a tool deadline, read
[references/execution.md](references/execution.md) and the bundled
[scripts/run-step.sh](scripts/run-step.sh) before staging that runner in the
build VM. Inspect existing work after a transport timeout before restarting it.
Keep progress and resource consumption observable; do not launch duplicate
installs or builds.

## Verify the saved artifact

Verify the requested behavior through commands, APIs and protocol clients. Never
perform browser testing. Derive positive and failure checks from the environment's
contract rather than copying checks for another stack. Keep external credentials
out of the template and provider-dependent checks separate from image acceptance.

Complete the build only after installed capabilities pass in a fresh VM by
immutable template ID. If delivering an alias, assign it after that verification
and check a second fresh boot through the alias. Require real exit codes and
expected outputs; READY alone does not prove the user's workload works. Reclaim
temporary VMs/processes while preserving requested deliverables and evidence.
Report the ID, alias when applicable, installed versions, measured resources and
timings, acceptance results and any concrete unmet requirement. Do not silently
substitute a snapshot or present a partial, failed or running build as complete.
