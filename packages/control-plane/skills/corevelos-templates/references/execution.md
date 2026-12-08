# Long installs across finite tool requests

Read the neighboring `scripts/run-step.sh`. Copy it with write_file into the
**build VM**, for example `/workspace/run-step.sh`; copying your own agent's file
into your agent VM does not stage it in another VM. Stage the researched install
script separately. The helper requires bash, GNU timeout, nohup and coreutils;
probe these first. Its job directory's parent must already exist.

Launch with one short run_command:

    bash /workspace/run-step.sh /workspace/install-job-1 1200 /workspace/install.sh

The helper detaches with redirected I/O and imposes its own 1200-second deadline.
It refuses to launch the same job directory twice. Poll with short run_command
or read_file calls: read phase, `tail -c 6000 /workspace/install-job-1/log`, and
check whether exit-code exists. Read the final numeric exit-code and expected
capability output; a missing exit-code means incomplete, not zero. Exit 124 is
GNU timeout expiry; a killed process may report 137. Do not print secret log data.

If the transport expires after admission, read the existing job's pid/phase/log
and exit-code before doing anything else. An existing directory with starting
phase and no live worker is an uncertain launch: inspect it; do not erase it and
repeat installations blindly. After diagnosing and fixing a failed step, use a
new job directory for a deliberate retry. Stage multiple bounded steps when
that gives better progress and recovery than one monolithic install.

An unavailable command or agent stream is not an installation failure. Inspect
native sandbox state and the saved completion record before changing the recipe.
A paused VM or a funding/control-plane refusal can interrupt an otherwise working
environment. Preserve evidence and report that boundary; do not reinstall,
recapture or change credentials to compensate. If verification was interrupted,
report the artifact as built with acceptance incomplete, rather than verified or
proven broken. Reclaim your temporary resources through permitted lifecycle calls.

This helper bounds the installation step, not the VM lifetime or total task cost.
Refresh the build VM's finite timeout before expiry while remaining inside the
overall plan. Stop any services/install descendants you started before capture,
retain recipe/evidence outside temporary VMs, and remove job logs before capture.
