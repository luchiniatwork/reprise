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
