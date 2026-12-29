# Offline inspector verification in Chromium

Use the [local browser driver](../../scripts/check-inspector.py) for the [offline inspector contract](../../specs/runtime.md#local-inspector). This checks the built pages, not a host, a DOM recorder or a proof. Keep the [classic walkthrough](../../README.md#open-the-local-inspector) and the [Lean migration gate](../typescript-engine.md#gates-in-order) separate. A passing classic run does not qualify the Lean page.

## Local Linux route

Use a trusted, disposable x86-64 Linux desktop or VM with **outbound traffic denied** for the browser run. Prepare the toolchain and artifacts beforehand. Do not provide credentials, existing profiles, host connections or production data. Use a private writable temporary filesystem with enough room for a fresh Chromium profile. Do not collect or upload the profile, debugger packets, screenshots, logs or witness files.

- Use an ordinary non-root account. Supply a trusted, full Chromium executable with its normal Linux sandbox already working, for example the distribution Chromium on a Debian desktop VM. Use a current build with headless mode, debugger pipes, `chrome://sandbox/`, Web Crypto and the local runtime's required browser capabilities. The binary and OS must support Chromium's namespace or packaged sandbox and seccomp. Do not change sandbox policy, pass browser flags or use an override wrapper to get a pass.
- From a clean trusted checkout, use `nix develop --no-update-lock-file` with Bun 1.4.4, Bash, Python 3.11+ (assertions enabled) and Node. No browser driver package or web server is required. The executable is supplied separately, **not** installed by the shell. Run from the repository root.

```sh
export CHROMIUM=/usr/lib/chromium/chromium  # use the actual absolute path on this runner
nix develop --no-update-lock-file
export LEAN_NUM_THREADS=2
export VERIFIER_BUILD="$(git rev-parse HEAD):bun$(bun --version):lean$(lean -V)"
python3 scripts/check-inspector.py --preflight "$CHROMIUM"
python3 -B tests/test_inspector_chromium.py -v
node --check scripts/inspector-controls.js
bun run build
python3 scripts/check-inspector.py "$CHROMIUM"
```

Stop on any nonzero exit. Preflight requires Chromium itself to report **You are adequately sandboxed.** over inherited debugger pipes. It does not load an inspector. The [harness tests](../../tests/test_inspector_chromium.py) cover file selection, CLI guards, synthetic protocol packets and real disposable witness generation and verification in Bun. They do not run Chromium.

### Require the live Lean page

First build the reviewed browser runtime and its page **after** `bun run build`, which recreates `build/examples/`. Use the runtime producer's instructions for the same checkout. If a native Lake step is required, run `bun formal/lean/cedar/prepare.mjs` before Lake. Neither a native executable nor the [browser-target UI module](../../examples/inspector-lean.ts) alone supplies this artifact. Without the runtime and all its offline assets, the gate remains blocked. Do not copy or rename the classic page, supply precomputed answers or connect to a running process.

In the same shell, with network egress denied:

```sh
python3 scripts/check-inspector.py --lean "$CHROMIUM"
```

Require exit 0 and **PASS offline file walkthrough: Lean**. No fallback. The driver requires a separate `build/examples/inspector-lean.html`, observes its actual `file:` document request and navigation, and checks the [MedalReview](../../examples/medals.machine.json) source fingerprint and live UI. Review the runtime build and dependencies separately: observed behavior cannot attest which executable produced a decision.

## CI route: disposable offline Linux job

This is a runbook, not an enabled workflow. Use a protected CI job for a **reviewed integrated commit only**. Do not run pull request code, a mutable branch tip or a synthetic merge. The CI controller stays outside the guest. Use the [Linux prerequisites](#local-linux-route) above and a job timeout that covers both builds plus at least ten minutes for the two browser runs.

1. **Provision before execution.** The trusted controller supplies `EXPECTED_SHA` (the approved full Git commit ID), `CHROMIUM` (absolute executable path) and a pinned VM image. Materialize a fresh checkout at that exact SHA with Git metadata, no persisted checkout token, no old `build/` or shared writable caches. Verify `git rev-parse HEAD` and a clean `git status --porcelain` before running repository code. Preload the locked shell with `nix develop --no-update-lock-file --command bun --version` and materialize the pinned Cedar sources with `nix develop --no-update-lock-file --command bun formal/lean/cedar/prepare.mjs` before any Lake invocation. Stage all reviewed browser compiler, library and runtime dependencies for offline use. Never pre-stage inspector results or witnesses.
2. **Bind the producer.** In this example `/opt/reprise/bin/build-lean-inspector` is a required, image-pinned CI adapter, **not a repository command**. Configure it at image review time to run the approved runtime producer's exact build recipe in the current checkout, without fetching anything. It must build the live Lean/Cedar runtime, compatible hashing, UI and complete local assets into `build/examples/` without replacing the classic bundle. Pin the recipe and dependencies to the approved revision in the job definition. If no producer is available, keep the job blocked; the UI module alone cannot fill this step.
3. **Run on those same inputs.** Boot the prepared private disk in a single-use VM with no network interface, credentials, host shares or agent sockets. Keep the checkout, Nix store and dependency inputs unchanged across the boundary. The controller verifies the image and disk identity before boot and passes the original approved SHA independently of the checkout. Execute the following Bash step as the ordinary guest user from the checkout root. Both builds and both walkthroughs run in that guest. No second checkout, artifact download, reconnect or browser sandbox adjustment is needed. Nix offline mode is not a substitute for guest isolation.

```bash
set -euo pipefail
umask 077
: "${EXPECTED_SHA:?approved commit required}" "${CHROMIUM:?absolute executable required}"
export EXPECTED_SHA CHROMIUM LEAN_NUM_THREADS=2
[[ $EUID != 0 && $EXPECTED_SHA =~ ^[0-9a-f]{40}$ && $CHROMIUM == /* && -x $CHROMIUM ]]
[[ $(git rev-parse HEAD) == "$EXPECTED_SHA" ]]
changes=$(git status --porcelain --untracked-files=all)
[[ -z $changes && ! -e build/examples ]]
job_dir=$(mktemp -d)
export job_dir
nix develop --no-update-lock-file --offline --command bash -seu -o pipefail \
  >"$job_dir/diagnostics" 2>&1 <<'VERIFY'
export TMPDIR=$job_dir
[[ $(bun --version) == 1.4.4 ]]
lean_version=$(lean -V)
export VERIFIER_BUILD="$EXPECTED_SHA:bun1.4.4:lean$lean_version"
python3 scripts/check-inspector.py --preflight "$CHROMIUM" >"$TMPDIR/sandbox"
grep -q '^Chromium Linux sandbox confirmed: ' "$TMPDIR/sandbox"
python3 -B tests/test_inspector_chromium.py -v
node --check scripts/inspector-controls.js
bun formal/lean/cedar/prepare.mjs
bun run build >&2
[[ -x /opt/reprise/bin/build-lean-inspector ]]
/opt/reprise/bin/build-lean-inspector >&2
[[ -s build/examples/inspector.html && -s build/examples/inspector-lean.html ]]
python3 scripts/check-inspector.py "$CHROMIUM" >"$TMPDIR/classic"
grep -Fxq 'PASS offline file walkthrough: classic' "$TMPDIR/classic"
python3 scripts/check-inspector.py --lean "$CHROMIUM" >"$TMPDIR/lean"
grep -Fxq 'PASS offline file walkthrough: Lean' "$TMPDIR/lean"
[[ $(git rev-parse HEAD) == "$EXPECTED_SHA" ]]
changes=$(git status --porcelain --untracked-files=all)
[[ -z $changes ]]
exec >"$job_dir/report"
grep -Ex 'Chromium Linux sandbox confirmed: [A-Za-z]+/[0-9.]+' "$TMPDIR/sandbox"
for mode in classic lean; do
  printf '%s PASS\n' "$mode"
  grep -Ex 'Fresh file navigation to interactive Booking r4: [0-9]+\.[0-9]{3}s' "$TMPDIR/$mode"
done
grep -Ex 'First interactive Cedar selection: [0-9]+\.[0-9]{3}s' "$TMPDIR/lean"
grep -Ex 'COUNT fork and replay round trip: [0-9]+\.[0-9]{3}s' "$TMPDIR/lean"
VERIFY
printf 'commit %s\n' "$EXPECTED_SHA"
cat "$job_dir/report"
```

Require a successful guest exit **and** the complete report. A missing input, dirty tree, unsupported sandbox, timeout, failed assertion, missing pass marker or missing timing fails the job. No retries on a less restricted runner. Return only the approved SHA, browser version, named outcomes and numeric timings via the controller's local result channel. On failure report only a fixed stage name and exit status. Keep raw output inside the guest, disable tracing and artifact collection, and destroy the guest and private disk on every exit. See [failure diagnostics](#failure-diagnostics) for triage.

## What the run establishes

- Each invocation starts a disposable profile. The [pipe client](../../scripts/inspector_chromium.py) enables offline mode and URL blocking **before** navigation, checks offline status and monitors CDP events including blocked loads, WebSockets, CSP violations and runtime exceptions. Dedicated workers wait for the network guard before resuming. Other child targets fail. No response is supplied via DevTools. These checks cover the observed page session, not all OS traffic; keep the runner isolated.
- The classic page runs the Booking, Order and Proof walkthrough. The Lean page requires `medals/m1`, `COUNT` minimum 2 → 16, replay from r0, a fork from r0 with minimum 3 → 12, and a further fresh negative minimum → 18. Check recorded inputs, public head and cursor, private snapshot, genesis and checkpoint replay, and the unchanged read-only source.
- Both pages must open new, disposable [shared-subset witnesses](../../src/README.md#open-a-private-witness) through the file picker and reject edited Order and Booking pointers before opening genuine evidence. Check oversize rejection, text-only initialization failure, Order p1/r1, payment before dispatch on a fork, Booking p2/r2, a simulated reservation success with a receipt on a fork, and unchanged source evidence. No worker runs. The [UI checks](../../scripts/inspector-controls.js) include keyboard focus, labels, reduced motion and a 360 CSS pixel viewport, not a full accessibility audit.
- Record browser version and elapsed seconds for fresh `Page.navigate` to an interactive Booking r4 journal, plus the first Cedar selection and the COUNT(3) fork/replay sequence. These wall times include rendering, automation and polling but exclude browser launch, fixture generation and builds. Report them only for completed runs. They are not kernel throughput, bundle size or proof evidence.

## Failure diagnostics

- **SUID sandbox helper**, **no usable sandbox**, a closed debugger pipe or no positive sandbox report: the runner does not qualify. Check the binary and available memory. Move to an already supported runner; do not disable isolation. A startup failure is not an inspector result.
- **Missing regular file** or classic alias: verify the build order and checkout. **Expected Lean, not classic**, missing Medals or fingerprint mismatch: check the artifact's entry point, selected kernel and matching example revision.
- **Chromium rejected** or **Worker rejected**: check support for the required DevTools domains and methods. **Nonlocal request**, **blocked resource**, **CSP** or an offline-status failure: inspect the build for missing local assets or a network dependency; do not enable the network.
- **Timed out**: allow 20 seconds for sandbox preflight, 120 seconds for initial runtime readiness, 30 seconds per UI transition and 240 seconds total for the page check. Check the last completed stage, runtime errors, resource limits and the [live renderer](../../src/inspector/view.ts). A partial log is not a pass.
