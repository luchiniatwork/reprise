# Offline Lean inspector (opt-in)

From a trusted checkout on Linux x86-64, run from the repository root:

```sh
nix develop --no-update-lock-file --command bun run build
nix develop --no-update-lock-file .#browser --command bun run build:lean
nix develop --no-update-lock-file .#browser --command bun formal/lean/browser/check.mjs
```

The classic build remains independent. It recreates `build/examples/`, so run it **before** `build:lean`. The latter is additive. Keep `inspector-lean.html`, `inspector-lean.js` and `inspector-lean-NOTICES.txt` together there. Open the HTML directly from disk in a current browser with WebAssembly and Web Crypto. No server, host process, network, extension, special flags or storage. The first **preparation** needs network access to the pinned inputs; the built page does not. To stage only the sources, run `nix develop --no-update-lock-file .#browser --command bun formal/lean/browser/prepare.mjs` first. Set `REPRISE_BROWSER_OFFLINE=1` for the disconnected build so missing inputs fail before fetching. See the [offline Chromium runbook](../../../docs/verification/chromium.md) for VM isolation and the required positive sandbox check. Do not use untrusted build directories, tool paths, modules, machines or evidence.

## Try it

- Select `medals/m1`. Lean runs the authored [MedalReview](../../../examples/medals.machine.json) from initialization and sends COUNT with minimum **2** (total **16**). Select p0, fork r0, then send COUNT with **9** (denied, still r0) and **3** (total **12**). Verify from genesis. The original still has 16.
- Follow the [local walkthrough](../../../README.md#open-the-local-inspector) for Booking, Order and Proof. Use only fake worker outcomes. The [private witness walkthrough](../../../src/README.md#open-a-private-witness) works here too. Select the local files, never paste a URL. Inspect the violated rule and fork before failure. Reopening a tampered recording must fail before display.

## Boundary

[The cross-build](cross.mjs) uses the optional Emscripten 6.0.9 shell from the repository's locked nixpkgs. [Preparation](prepare.mjs) checks the compiler's version and Git hash, verifies the matching Lean source archive with SHA-256 before extraction, and uses [the pinned Cedar and Batteries sources](../cedar/README.md#dependency-and-proof-boundary). No stage0 bootstrap executable or prebuilt Wasm is downloaded. The ignored `build/lean-browser/` contains private build intermediates and the standalone `reprise.wasm`; the browser never loads this directory. For a fresh reproduction use a fresh trusted checkout. Compare the emitted SHA-256 values on the same pinned platform. The embedded module digest detects damage, not replacement of the script.

- Lake emits C for the actual Reprise and vendor modules. The native `lean -c` regenerates [the needed standard-library modules](stdlib.txt) from the same distribution. Names such as LSP and widget occur because Lean reuses specialized collection/JSON functions from these modules. They do not start services. The Wasm linker drops unreachable sections. The explicit list and startup order are compiler-version dependent. Recheck on any toolchain or dependency change: a missing symbol or newly needed top-level initializer must fail the link. Never ignore undefined symbols.
- The only entry is [the private session](Session.lean), not the Lean elaborator. The build retains the generated pure constant assignments and persistence calls in dependency order, without running unrelated compiler, tactic or host initializers. [The ABI shim](session.cpp) starts Lean's allocator and objects, using its single-threaded runtime and portable `mpn`/`mpz` code. Only the original `ST.Ref` portion of `io.cpp` is needed. There is no OS or libuv adapter. The [same SHA-256 implementation](../Reprise/Compiler/Fingerprint.lean) hashes canonical UTF-8 in native and Wasm builds.
- [The transport](../../../src/lean/wasm.ts) passes complete JSON frames to `Bridge.respondWith` over instance memory, checks capabilities and uses the existing typed client and verifier. libc sees an empty environment and a fixed zero clock for uncontended atomic waits. File descriptor operations and exits trap. The browser has no worker adapters. Errors do not trigger retry, another engine or remote calls. The [entry](../../../examples/inspector-wasm.ts) checks the embedded module and mounts the existing async UI. Its classic script includes no JavaScript interpreter or Cedar parser.
- Trusted local use only: a call executes synchronously on the page thread; large inputs can block it or exhaust Wasm stack or memory. Reload after a trap. All recordings are private, in memory and lost on reload. No authenticity, sandbox for hostile input, proof of cross-compilation, performance guarantee or change to the default inspector is implied.

### Maintaining the link

A new reachable specialization can require another standard-library module even when the top-level imports did not change. To identify its source, use `$(em-config LLVM_ROOT)/llvm-nm --extern-only --defined-only -j` on the distribution's `lib/lean/libInit.a`, `libStd.a` or `libLean.a` under `lean --print-prefix`. The `initialize_…` symbol **in the same archive member** identifies the module. Those native archives are for diagnosis only. Review its Lean source before adding the module to `stdlib.txt`; if it needs dynamic values, review their dependency order and test the affected operation too. The cross-build does not support arbitrary module side effects. For project globals inspect the matching generated Lake C initializer instead. In particular, `Reprise.Core.Turn` initializes the persistent `drain` closure used by initialization, deliveries and advances. Constructing the closure does not run a turn.

## Checks and measurements

[check.mjs](check.mjs) matches the installed files against a freshly bundled module. It runs the [portable differential suite](../harness/README.md) in both input modes, checks native interoperability, Cedar validation and evaluation, Unicode, archive digests and [ordered reads through rollback](../tests/coverage/reads.mjs), then imports the actual script with a DOM recorder. This is **Bun, not a browser test**. It does not test browser layout, `file:` policy, keyboard navigation or cold page load. Run the separate network-blocked browser walkthrough before drawing deployment conclusions.

The optional [benchmark](bench.mjs) also needs the existing pinned authoring parser to lower the larger chart, outside the timed runs. It is not shipped to browsers.

```sh
nix develop --no-update-lock-file --command bash -ec '
  export LEAN_NUM_THREADS=2
  (cd formal/lean/cedar && bun install --frozen-lockfile --ignore-scripts)
  bun formal/lean/browser/bench.mjs
'
```

Historical runtime-only measurements (`64b8bf5`, **before** the speculative read capability and guarded consumer changes): on one shared Linux x86-64 machine the compiled module was 3,443,704 bytes; the classic Lean script including base64 was 4,652,212 bytes versus 134,323 for the TS script. Five trials of creating and inspecting Booking, Order and Proof under Bun 1.4.4 had medians of 42 ms for TS, 156 ms for a native child and 201 ms for Wasm (80 ms median for instance setup and handshake). The module bytes were already in memory: no HTML, DOM, base64 decoding or disk load. Later trials may use compiled code caches.

[Castle](../../../examples/toy-battle/README.md) seeds 1–30, 3,376 attempts plus one replay, one job: 4.17 s for TS v2, 12.12 s for native Lean v3 and 20.85 s for Wasm v3. Each Lean run used one warm session with one game per batch, including transport and independent inventory checks. Chart preparation was excluded. The two Lean runs check identical counters; v2 checks the shared outcome and coverage counters, not the same implementation or chart. These numbers illustrate costs, not a speed ratio or approval to change defaults.
