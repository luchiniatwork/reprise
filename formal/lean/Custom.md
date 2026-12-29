# Specialist guide: prove a notice uses the right reservation

[Contract](../../specs/verification.md#specialist-proofs-opt-in-only) · [Public Lean interface](Reprise/Custom/V1.lean) · [Reviewed statement](../../examples/proofs/notice/Statement.lean) · [Consumer proof](../../examples/proofs/notice/Proof.lean)

A valid `id` need not be the *right* ID. For the exact compiled Booking, every
published root `notice` must contain the same nonempty reservation ID as the
latest **strictly earlier** accepted, correlated root `reserve` success. There
must be such a success. Compare the captured request against the result, not
against a receipt or the current context.

## Run the separate trusted job

**Blocked on this revision.** The support, driver and toolchain inputs have
changed since the protected lock. Do not run the specialist job, negative
tests or update pins without independent review and explicit authorization.
The expected results below describe a matching reviewed environment, not a
current verdict. Built-in proofs do not satisfy this gate.

Use a reviewed, clean checkout, not a PR job. Review the statement, package,
[registration and observer](../../scripts/custom/notice.mjs), [pins](../../scripts/custom/notice.lock.json)
and [driver](../../scripts/verify-custom.mjs) before use. Even opening Lean
sources in an editor can run code. Use an isolated account or VM with no
credentials, production services, agent forwarding or sensitive mounts.

A clean clone is **not sufficient**. Disable automatic editor, language
server and build startup before opening the checkout. Provision the following
ignored inputs separately, on a trusted immutable tree, before inspection or
verification. Neither command downloads dependencies, repairs the inventory
or accepts new hashes from the local preparation manifest.

- Supply `formal/lean/lake-manifest.json`, the 139-byte Lake 1.3.0 manifest
  for this project with no packages, raw SHA-256
  `80dc4d34a62493ca08495dc951fed8972e618a508410ced05d31809245c2c3a7`.
- Supply `formal/lean/cedar/vendor/` from a separate clean preparation using
  the [reviewed recipe](cedar/prepare.mjs), raw SHA-256
  `30f15903055160422b0655705a2cba1b5e62276de37e98c342c5e43bbcda585f`.
  Independently check both archive revisions and digests, the three import
  insertions, and the closure of `Cedar.Spec.Evaluator` and
  `Cedar.Validation.Typechecker`. Do not use the recipe's existing-directory
  shortcut as a check. Require all 43 Cedar and 33 Batteries sources, three
  license/notice files and the exact generated `manifest.json`.

The [offline check](../../scripts/custom/inventory.mjs) uses fixed digests
in the [driver](../../scripts/custom/isolated.mjs). To reproduce them, hash
compact UTF-8 JSON with sorted keys and no trailing newline:

- `manifest`: `{files, version}`, mapping every emitted relative path except
  `manifest.json` to its raw SHA-256 in lowercase hex, with the recipe's raw
  SHA-256 as `version`. Check the path grammar, scalar digests and complete
  map identity before pretty printing. Require the exact on-disk format
  before using listed paths and verify the recipe's emission order when
  replaying the import closure in memory.
- `sources`: the map from `cedar/vendor/`-prefixed paths to exact patched
  UTF-8 source text (816,421 source bytes). Only these vendor files enter
  `supportDigest` and the staged library, alongside the checked Lake inputs,
  toolchain file and selected Reprise sources.

An absent, altered, partial, extra or linked inventory fails before candidate
pins or an isolated build (exit 2). The driver checks the snapshot again for
each consumer. The helper is part of `driverDigest`. These checks do not
approve the lock, authenticate host imports or protect against concurrent
writers or mount changes. Protect the checkout and environment independently.

The checked-in tool pin is for the repository's **x86_64-linux** Nix shell.
Provision the shell and store inputs first. Require `/usr/bin/prlimit` and
`/usr/bin/bwrap` with unprivileged user namespaces, network isolation and
`--disable-userns` support. No package download or dependency installation
is part of checking. From the repository root:

```sh
nix develop --no-update-lock-file
export LEAN_NUM_THREADS=2
export VERIFIER_BUILD="$(git rev-parse HEAD):bun$(bun --version):lean$(lean -V)"
bun scripts/verify-custom.mjs --require-proof --trusted notice --demo booking
```

Expect exit 0: the companion rule, all five inferred reads and
`custom.results[0]` are **Proved**. The custom replay has two triggers, one
on the retry. Its status is only **Bounded**. A mail failure, stale success
with another ID and a stale mail reply do not change the source of the ID.
The accepted reserve receipt deliberately differs from the result.

```sh
private=$(mktemp -d)
bun scripts/verify-custom.mjs --require-proof --trusted notice --demo mismatch --witness "$private/notice.json"
```

Expect exit **1**, not a build failure. Only the request expression in the
disposable definition changes to `$input.customerId`. The non-null read is
still proved. The original custom theorem no longer applies
(`proof.status: Unknown`, `different-reviewed-target`). The independent
observer reports **Violated** at p3/r3 and points to the source expression,
result at p2 and request at p3. Inspect the **private** archive locally:

```sh
bun -e 'import {importJournal} from "./src/runtime.ts";
const actor = await importJournal(await Bun.file(process.argv[1]).json());
const {entries} = actor.inspect();
console.log(entries[2].cause.recorded.result, entries[3].decision.intents[0].request)' "$private/notice.json"
```

This prints R7 versus C7 for the demo. No adapters run. Never publish a real
journal, failure details or unchecked diagnostics. The CLI creates a new
0600 witness only on request; it does not overwrite files. No proof or
attestation is carried by the archive.

To supply data instead, replace `--demo booking` with one JSON file. Use the
[bounded request](../../specs/verification.md#bounded-search) with an initialization
`start` (not a checkpoint or archive), optional `companion`, `search`, and
an `attempts` array. These are ordinary `{recorded, worker?}` samples in
**execution order**, without a timeline. The driver uses `start.timeline`.
Include the actual `{src, request}` reference on worker replies. The demo can
be exported with `bun -e 'import {demo} from "./scripts/custom/notice.mjs";
console.log(JSON.stringify(demo("booking")))'`. Use trusted unique-key JSON
within the [proof limits](Static.md#local-driver-and-limits), at most 128
attempts, and no steps after unsuccessful initialization. A separate search
checks the built-ins; a custom proposition need not be decidable and the
custom observer checks **only this journal**, restored from genesis.

Exit 0 requires every proof, including at least one inferred read. Exit 1
requires a replayed violation. Exit 3 means an incomplete gate, such as a
different target without an observed failure or an uncompiled proof. Exit 2
means invalid input, unavailable isolation or tools, stale pins, audit failure,
contradictory evidence or other verification error. Do not treat any nonzero
exit as proof. A failed check does not refute the rule.

At both Statement and Proof, the [launch result check](../../scripts/custom/outcome.mjs)
rejects thrown or returned spawn errors (including reported timeouts and
buffer overflow), signals, missing or invalid exit status, missing or
nonbinary streams and either stream over 16 MiB. A successful exit requires
nonempty stdout and empty stderr. A failed exit must not supply object bytes.
These definite failures give exit 2 before printing a report or writing a
witness, even with a reproduced violation. The helper is in `driverDigest`.

**Remaining ambiguity:** With no separate failure, a nonzero exit and empty
stdout still give `statement-build-failed` or `proof-build-failed` (**Unknown**),
with or without stderr. This includes ordinary source rejection, but a late
sandbox, import or compiler resource failure can look the same. Do not infer
the cause from a number or diagnostic text. Only the independent audit below
can establish the custom proof; the launch check passes on opaque bytes only.

## Write and review an extension

1. **Pin one artifact.** Start a separate package like
   [notice](../../examples/proofs/notice/lakefile.toml) with the same Lean
   toolchain and only the local `reprise` dependency. For Booking import
   `Reprise.Custom.V1.Booking`, which re-exports the [existing complete typed
   artifact](Reprise/Proofs/Verification/Invariants/Booking.lean). For another
   target expose its complete compiled value from a similarly reviewed
   support module, using [artifact quotation](Static.md#check-an-application).
   Never transcribe another graph. Put no code or package path in the machine.
2. **Review the proposition first.** In `Statement.lean`, define
   `Reviewed.chart : Reprise.Definition` and `Reviewed.Property : Reprise.Definition → Prop`.
   Check the quantifiers, chronology, paths, field presence, identity, permitted
   assumptions and possible vacuity. A reviewer must understand the actual
   definitions, not just their names. The support module and this file are
   trusted. No proof-specific assumption belongs here.
3. **Use V1 observations.** Open `Reprise Reprise.Custom.V1`. `Every d P`
   covers all raw initializations and all raw steps after arbitrary
   [reachable prefixes](Verification.md#domain). Use `Attempt.root?`,
   `paths`, and `root.input.get?` / `root.context.get?` for settled fields.
   `acceptedCause?` uses actual admission and acceptance. `intents` is the
   ordered decision array. `Published` uses membership, root incarnation and
   worker ID; read `p.request.get?` on the invocation itself. `success?`
   retains generation and **result**. `Latest` splits the newest-first history
   at an actual success, requires `Correlated` against the previous root's
   pending invocation, and excludes any newer matching success. `latest_here`
   and `latest_skip` introduce and preserve that witness.
4. **Prove the invariant.** `Proof.lean` imports only `Statement`. Supply the
   exact `theorem Proof.checked : Reviewed.Property Reviewed.chart`.
   `prove` asks for an initialization argument and one `Turn` preservation
   argument with the incoming history invariant. `Started`, `Turn.pending`,
   `rollback` and `failed_start` expose kernel facts without a draft or bridge.
   [Booking helpers](Reprise/Custom/V1/Booking.lean) prove local consequences:
   the initial field is null; a step either preserves it or writes the correlated
   reserve result and publishes no intent; any notice captures the resulting
   nonempty field. They follow `accepted_step`, actual selection and assignment,
   all indexed worker groups, entry capture, the existing data certificate and
   rollback. The **consumer** proves the historical connection by induction:
   the field is null or equal to the latest correlated result. A notice rules
   out null and the success-writing branch. Thus the incoming history, not
   the current turn, supplies its witness. No bound on steps or retries enters
   the theorem.
5. **Register in trusted code only.** Follow `notice` for the registration
   (`id`, `supportModule`, package directory, statement link, observer source
   and pure `observe` function). Select it explicitly in the specialist driver
   with its own protected lock and target inputs. Do not dynamically import
   paths from flags or requests. `prepare`, `withLibrary` and `checkInJob`
   are generic trusted driver functions, not a public evidence-ingestion API.
   The observer must return `{observations, triggers, firstFailure}` with only
   reviewed, redacted pointers and counters. Compare every ordered publication
   **before** updating history. Never presume a failed turn produced an intent.
6. **Review upgrades.** Only after separate authorization and independent
   review of the offline inputs, run
   `bun scripts/verify-custom.mjs --inspect-pins --trusted notice`
   to print candidate identities without building a consumer. Compare the
   exact changes with the protected lock; never automatically bless the
   output. Change the support namespace and semantics for incompatible API
   changes. Review changed statements and toolchains independently, adapt the
   proof, update pins manually and rerun the isolated checks. A changed chart
   needs a newly matched artifact and proof, not a different interpreter,
   `statechart/1` format or `reprise-core/1` profile.

## What the verifier trusts

The [data boundary](../../src/verification/target.ts) hashes canonical
`{machine, definition, semantics, id, statementDigest}` and the separate
property tuple `{semantics, id, statementDigest}`. The observer and built-ins
must agree on the artifact. The [isolated builder](../../scripts/custom/isolated.mjs)
checks UTF-8 source snapshots against external SHA-256 pins, including the
actual transitive support modules, effective Lake config, manifests,
`lean-toolchain`, Nix closures, Bun, observer, driver and both consumer files.
The statement has its own digest. `sourceDigest` records the ordinary verifier
sources; `applicationDigest` binds the audit command, pins and target. These
are provenance, **not authentication**. Protect the checkout, registration,
lock and verifier build identity outside this process.

Each job builds fresh support from source with Lake, no cache. It compiles
`Statement.lean` and `Proof.lean` separately with the pinned Lean compiler,
without running the consumer's Lake configuration or build hooks. Lean
macros can still run code. Only the fixed source files are staged. Each compiler has a separate namespace;
consumer outputs cross via a size-limited pipe. The [independent audit](Reprise/Custom/Audit.lean)
imports the statement, **not** the consumer. It recompiles the source with
Lean and compares all serialized fields and bindings with the supplied
artifact and `Reviewed.chart`. It reads the new proof module as data, rejects
extra imports, axioms, duplicate names and wrong theorem types, replays the
consumer declarations with `Lean.Kernel.Environment.replay` and runs
`Application.audit` in the reconstructed kernel environment. Only `propext`,
`Classical.choice` and `Quot.sound` are allowed. Neither generated extension
state nor success messages from the package certify the proof.

Processes use a cleared environment, no network, no host home, sockets or
repository mount, read-only pinned Nix closures and private `/proc`, null and
random devices. Only the support builder has a writable disposable Lake output
directory. The consumer writes only to private 64 MiB tmpfs. Limits include
60 seconds per consumer/check invocation (300 for the support build), 60 CPU
seconds per process, 16 GiB virtual address space, 32 MiB files, 256 file
descriptors, 2048 tasks per real UID and two Lean threads with `-M2048`.
These are **not** aggregate cgroup quotas. Trust the host kernel, Nix store,
Lean compiler, binary module decoder, SHA tools, sandbox and source review.
Do not process malicious Lean, arbitrary `.olean` files or untrusted PRs.
Sandboxing reduces exposure; it cannot verify the review, compilation,
quotation, observer, host, TypeScript equivalence or external effects. A
correct ID does not mean inventory accepted anything or the email arrived.

## Focused checks

The [synthetic boundary checks](../../scripts/custom/check-boundaries.mjs)
use temporary inventory fixtures and simulated launch results for both
stages. They do not import the driver, registration or consumer. Run them
explicitly with pinned Bun in an editor-free environment:

```sh
bun scripts/custom/check-boundaries.mjs
```

These checks do not validate actual dependencies, Lean, isolation or pins.
The following live checks remain blocked without separate review and explicit
authorization. From the repository root on the same trusted Linux host:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bun formal/lean/tests/custom.mjs
```

These [live checks](tests/custom.mjs) compare entire raw Lean decisions to
ordinary replay, including the Booking retry and correlation cases, probe the
consumer namespace, and deliberately re-pin fixed negative proof sources in
temporary test registrations. They are not run by the ordinary `bun test` or
[Lean checks](README.md#build-and-check). No gate reads cached reports.
