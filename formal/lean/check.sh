#!/usr/bin/env bash
# From the repository root: nix develop --command bash formal/lean/check.sh
set -euo pipefail
export LEAN_NUM_THREADS=2

node -e 'if (process.versions.bun || !process.versions.node.startsWith("24.")) process.exit(1)'
test "bun@$(bun --version)" = "$(node -p 'require("./package.json").packageManager')"
sha256sum --version | grep -F 'GNU coreutils'
bun test tests/docs.test.mjs tests/capabilities.test.mjs

(
  cd formal/lean
  bun cedar/prepare.mjs
  toolchain=$(<lean-toolchain)
  lean --version | grep -F "version ${toolchain##*:v},"
  lake build --wfail
  lake build reprise repriseBatch --wfail

  # Register standalone tests here; some other files are stdin drivers.
  lake env lean -DwarningAsError=true tests/KernelAxioms.lean
  lake env lean -DwarningAsError=true --run tests/Fingerprint.lean
  lake env lean -DwarningAsError=true --run tests/Verification.lean
  lake env lean -DwarningAsError=true --run tests/Static.lean
  lake env lean -DwarningAsError=true --run tests/Invariants.lean
  lake env lean -DwarningAsError=true --run tests/HostProofs.lean
  lake env lean -DwarningAsError=true --run tests/Resident.lean
  lake env lean --run tests/Kernel.lean
  lake env lean --run tests/Evolution.lean
  for test in Policies Lifetimes Turn; do
    lake env lean --run "tests/$test.lean"
  done
  bun tests/target.mjs
  bun tests/proof.mjs
  bun tests/requests.mjs
  bun tests/local-requests.mjs
  (cd cedar && bun install --frozen-lockfile --ignore-scripts)
  lake env lean -DwarningAsError=true --run tests/Selectors.lean
  bun tests/cedar.mjs
  bun tests/authoring.mjs
  lake env lean -DwarningAsError=true tests/Castle.lean
  bun tests/castle.mjs
  bun tests/coverage.mjs
  bun tests/arimaa-record.mjs
  bun tests/arimaa.mjs
  bun tests/selectors.mjs
  lake env lean -DwarningAsError=true --run tests/Mutations.lean
  bun tests/mutations.mjs
  bun tests/model.mjs
  bun tests/data.mjs
  bun tests/compiler.mjs
  bun tests/selection.mjs
  bun tests/runtime.mjs
  bun tests/local.mjs
  bun tests/local-ui.mjs
  bun tests/recovery.mjs
  node tests/bridge.mjs
  bun tests/bridge.mjs
  bun tests/audit.mjs
)

bun formal/lean/harness/self-check.mjs
bun formal/lean/harness/run.mjs --booking --compiled-input
bun formal/lean/harness/run.mjs --compiled-input
bun formal/lean/harness/run.mjs --booking
bun formal/lean/harness/run.mjs
