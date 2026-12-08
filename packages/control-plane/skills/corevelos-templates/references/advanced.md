# Larger, native and stateful environments

Read this when the requested environment needs substantial artifacts, conflicting
dependencies, native interfaces, background services or persistent state. Discover
which of these concerns apply; do not add complexity merely because it is listed.

## Dependency boundaries and artifacts

Build a compatibility graph across OS, CPU architecture, runtime/ABI, native
libraries, drivers and application versions. Verify that dependencies and binary
artifacts match the target guest. Isolate incompatible dependency trees and expose
explicit, tested entry points. Do not force resolver overrides merely to produce
a successful installation command. Use the target ecosystem's dependency
consistency checks when available.

A source-only dependency may require a deliberate build toolchain and a prepared
binary artifact. Preserve its provenance and install-script requirements. Do not
assume that a binary distribution exists, that all install scripts can be disabled,
or that accepting every install script is necessary. Probe the actual installed
capability, including native loading and first use.

Large bundles require checksums and scratch/install disk headroom. Reuse verified
artifacts and matching checkpoints rather than repeatedly resolving/downloading
an environment. If the available egress or resource budget cannot sustain the
chosen packaging path, research a supported alternative before repeating it.
If host preparation is actually required, specify its inputs and outputs without
inventing guest access to host files or operator credentials.

## Image, startup and platform responsibilities

Define what belongs inside the reusable image and what must exist per instance
or outside the VM. Record the startup owner, protocol/ports when needed, readiness
proof, runtime configuration, persistent state and recovery command. Do not put a
user interface, service, container engine or background daemon in the image unless
the workload needs it. Verify required kernel features, privileges, devices and
init/supervision behavior against the running guest; a MicroVM does not guarantee
that every host or container runtime assumption holds.

Keep startup idempotent: validate inputs, create required local directories,
launch requested services and report explicit readiness. Bound individual
connect/response attempts inside an overall startup deadline. A server must
outlive the finite command that launches it. Use a deliberate detached launcher,
supervision/lifetime lock and bounded logging appropriate to the target runtime.
Stale PID files are not proof of process identity; do not kill an unrelated
process based only on an inherited PID.

Some workloads require dynamic URLs, fresh identity, host lifecycle hooks,
external services or authenticated ingress. Determine which parts the supported
platform already implements. Build the reusable environment and runtime contract
within the available interfaces, and state any concrete integration still needed.
Do not infer authorization to publish a catalog, deploy external infrastructure,
change funding or expose an unauthenticated service from a template request.

## Identity and lifecycle

Include only source/data authorized for the resulting artifact's intended access
scope. Keep registry/provider credentials, application session keys, traffic
tokens and per-instance origins out of the reusable image.
Inject runtime configuration through the supported creation or command surface.
A capture/fork can inherit disk, RAM, processes and identity. Independent sessions
may need fresh credentials and a deliberate state migration. Determine the target's
behavior instead of promising automatic rekeying or URL repair.

Verify the relevant create, startup, restart, pause/resume and fork/restore paths
when the user expects them. Distinguish restoring the same logical session from
creating an independent one. When retention after source deletion is promised,
prove it with disposable state. Do not delete a shared backing artifact merely
because its original build VM has been removed.

## Acceptance and provenance

Use the real entry point and a minimal representative workload. Assert the
expected output/artifact or protocol behavior, including authentication and useful
failure cases where applicable. A generic health response does not prove the
application task. External-provider checks require separate credentials and cost
handling; their absence must not be hidden by a mocked success claim.

Record versions/digests, recipe hash, base revision/fabric provenance, phase
measurements, observed resource usage and cleanup. Reuse an accepted artifact only
when its inputs still match. Changes to assets, base or fabric invalidate relevant
prior evidence. Verify guest-agent compatibility after fabric upgrades; normal
boot alone does not prove compatibility with restore and fork.
