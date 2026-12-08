# Design a template for an unfamiliar workload

Use this method for the environment the user actually requests. It is not a
catalog of allowed technologies or a requirement to include particular tools.

## Translate the request into an acceptance contract

Infer reasonable defaults from the workload and explain material assumptions.
Ask only for missing information that changes the design and cannot be researched
or inferred, such as a private artifact destination or an essential hardware need.
Separate required behavior from optional enhancements: deliver a coherent minimal
implementation of the requested capability before expanding its feature set.
Record the behaviors users expect from a fresh instance, their inputs and outputs,
and a small test that proves each behavior. Distinguish preinstalled dependencies
from customer configuration and task data. Include negative behavior when it
matters, such as rejecting invalid input, missing auth or incompatible state.

Determine the OS/architecture, runtime and system interfaces, dependency versions,
startup process, persistence, network needs and access model implied by those
behaviors. Do not require a resident service, exposed application port, compiler,
package manager or external provider unless the requested workload needs it.

## Research the exact target and resolve unknowns

Start with the target's official installation/configuration documentation, release
artifacts, dependency manifests and source. Check compatibility for the exact
versions and execution mode, not a similarly named product or an older example.
Identify transitive/native dependencies, supported artifacts, checksums, install
scripts, required privileges and first-use downloads. Inspect existing base
capabilities before deciding what to install or replace.

Keep a compact evidence record for consequential decisions: the requirement,
official source or inspected manifest, observed version/platform, and any remaining
assumption. If web documentation is unavailable, inspect installed metadata,
release artifacts or upstream source and state the limit. Do not label an
unresearched choice as verified. Select compatible versions deliberately, then
save exact resolved dependencies and artifact revisions; a later reproduction
must use those inputs rather than resolve broad version ranges again.

For each consequential uncertainty, state a hypothesis and run the smallest
bounded probe that can resolve it. Check the actual process, file or protocol
response, including its exit status. Use the result to select or revise the
approach. Do not keep installing alternatives without establishing why the prior
one failed. Retain useful non-secret observations in the task's checkpoint.

## Select a feasible build and integration approach

Check deployment capabilities and available compatible bases. Choose among reuse,
customizing a clean source VM and native capture, or importing a prepared OCI
image according to what the request needs. This choice follows from evidence;
no image name or language determines it automatically. A container image must
also meet the sandbox's guest-agent and readiness contracts.

Derive a dependency/install order. Separate conflicting environments; pin or lock
inputs appropriately; verify downloaded artifacts; stage small generated files
through the file API. For large assets, choose a supported artifact/registry path.
Do not invent an upload destination, supported tool, hardware capability or host
integration. When an actual platform boundary blocks one part, investigate a
supported alternative and state the remaining requirement precisely.

Keep build-time preparation, instance startup and customer execution distinct.
Bake reusable dependencies into the template. Leave customer credentials and
identity for runtime injection. Make startup deterministic and local where
possible; do not hide installation or large downloads in a readiness command.

## Estimate, measure and adapt

Estimate each phase from artifact sizes, dependency resolution, compilation,
service initialization and verification work. Account for installed size plus
concurrent downloads, unpacked archives, temporary build outputs and caches.
Use actual platform limits, existing workloads and source resource observations
to select a base and concurrency. Sandbox resources come from its base; do not
invent unsupported resource override fields.

State phase deadlines and an overall time/resource plan before expensive work.
Set bounded command deadlines and a finite VM lifetime, refreshing it deliberately
within the overall plan. Compare progress against the estimate. Resume matching
checkpoints instead of repeating completed work; revise an estimate with evidence
when the workload warrants it. Do not replace this reasoning with a fixed budget
borrowed from a previous language or application example.

## Prove the artifact rather than the installation session

Implement the acceptance checks before capture where useful, run them in the
source, and rerun them in a fresh sandbox from the resulting immutable revision.
Do not install missing dependencies during fresh verification: that would prove
the verifier session, not the saved template. Check ordinary command/file access
as well as the intended workload. Version output and a generic health response
are evidence of only those narrow facts, not the full requested capability.

For a multi-stage workload, exercise the public entry point through to its final
output; isolated imports can miss disagreements between components. Define shared
input/output contracts and use the target ecosystem's schema or type validation
where useful. Check that alternate paths representing the same result agree on
field names, types and meaning. Include a repeat operation and a relevant failure
path when they can change that contract.

Choose fixtures that actually require each claimed capability, with an observable
expected result. An input that bypasses a processing stage cannot prove that stage
works. When a check fails, compare the observed response with the intended contract
before changing either implementation or test. Repair the cause in the source
and retained recipe, preserve the failing evidence, and rerun the affected checks;
do not weaken an assertion simply to make the build pass.

For persistent or identity-sensitive behavior, test the relevant lifecycle using
disposable state. For an alias, verify the alias resolves to the accepted artifact
and boots successfully. Export the recipe, version/provenance record and bounded
acceptance results before cleanup. A successful template is the environment the
user requested, with its capabilities demonstrated after capture.
