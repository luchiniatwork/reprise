# Arimaa · local two-player example

The [authored chart](../examples/arimaa.cedar.json) uses the original [game rules](https://arimaa.com/arimaa/learn/rules.pdf) supplied for this experiment (including the precedence list on page 2). See the [Arimaa Public License](https://arimaa.com/arimaa/license/current.txt) before distribution. Local educational and research use only. No clocks, matchmaking, accounts, ratings or network authority. See [notation](arimaa-records.md) for the independent syntax reader.

## Play and verify

From the repository root in the [pinned shell](../formal/lean/README.md#build-and-check), prepare the native binary and the build-only Cedar parser once:

```sh
bun formal/lean/cedar/prepare.mjs
(cd formal/lean && lake build reprise --wfail)
(cd formal/lean/cedar && bun install --frozen-lockfile --ignore-scripts)
bun examples/arimaa/play.mjs
# Optional historical version (1 or 2)
bun examples/arimaa/play.mjs 2
```

The [terminal client](../examples/arimaa/play.mjs) is for two people sharing a terminal. Try this opening, or issue individual `place g E d2` commands to customize every square. For `setup`, give pieces left to right, lower rank first, in Gold's orientation for both sides.

```text
setup g RRRRRRRRCDHMEHDC
setup s CDHMEHDCRRRRRRRR
step g d2 d3
end g
step s d7 d6
end s
log
```

`board` displays the position; `log` prints completed lines. Use `undo g` to retract Gold’s last action or `cancel g` to start that draft over. For legal replay and differential testing:

```sh
bun examples/arimaa/replay.mjs game examples/arimaa/example.txt
bun examples/arimaa/replay.mjs game examples/arimaa/example.txt 1
bun examples/arimaa/replay.mjs archive path/to/extracted.tsv
bun examples/arimaa/monte-carlo.mjs 10 1
bun formal/lean/tests/arimaa.mjs
```

The [score-sheet adapter](../examples/arimaa/replay.mjs) checks labels, tries alternative groupings of flat steps on disposable native snapshots, checks captures at their exact steps, then commits the matching commands. It verifies the final native journal. A `lost` marker must agree with a terminal result. A score sheet can end before the game ends. This is different from the syntax-only checker. The [sample](../examples/arimaa/example.txt) and default test fixtures are synthetic. For official downloads, screening, native replay, performance profiling and discrepancies, see the [historical corpus](arimaa-history.md).

The [simulation client](../examples/arimaa/monte-carlo.mjs) uses an [independent rules model](../examples/arimaa/oracle.mjs), not the referee, to select actions and check the board, captures, step counts, repetition and outcomes. Reproduce a failed seed with `bun examples/arimaa/monte-carlo.mjs 1 SEED`. Its command prefix goes to stderr on failure. Seeds 1–500 exercised 3,197 pushes, 2,444 pulls and 3,253 captures. All ended by goal under this advance-biased policy. The [native cases](../formal/lean/tests/arimaa.mjs) separately exercise elimination, immobilization, third occurrences, synthetic repetition-only search, trap sacrifices, goal precedence, annotation errors and branch isolation. These are tests, not a proof of equivalence.

## Rule versions

Order business versions by the date the **rules** applied, not by when a chart happened to be written. Use `arimaa(kernel, version)` with a string business version. Each file is a complete `statechart/1` definition. Neither commands nor the result column select rules. The default for new games remains version 3.

| Version | Repetition key | Third occurrence on END | Rabbit loss |
| --- | --- | --- | --- |
| [1](../examples/arimaa-v1.cedar.json) | Board alone | Mover loses | Continue with one side out; draw when both are out |
| [2](../examples/arimaa-v2.cedar.json) | Board and next player | Mover loses | Same as v1 |
| [3](../examples/arimaa.cedar.json) | Board and next player | Illegal | Losing the last rabbit loses; mover wins simultaneous elimination |

The [official rules page](https://arimaa.com/arimaa/learn/rulesIntro.html) records the May 28, 2005 and July 1, 2008 changes in its HTML comments under Special Situations, including the previous draw and repetition clauses. See [archive dates](arimaa-history.md#version-selection) for the distinction between publication and observed server behavior.

In versions 1 and 2, a third occurrence is a legal but losing turn: do not block the fourth step or force revision for repetition. Passes are still forbidden. Check goals first, then no rabbits on either side (`reason: "draw"`, empty winner), then loss by repetition, then immobilization. The terminal state, not a nonempty winner string, signals completion. All versions share the same draft editing and takeback conventions.

Keep journal identities pinned. A local development journal made with the earlier prototype labelled `1` is not a historical ruleset. Keep its embedded definition and fingerprint for native replay; never reinterpret it under a different definition. The [notation chart](arimaa-records.md) has its own identity.

## Player commands

`player` is `g` or `s`. The caller authenticates the seat. Squares are zero-based, `a1 = 0`, `h1 = 7`, `a8 = 56`, `h8 = 63`. Positive board entries are Gold, negative Silver, zero empty. Absolute ranks 1–6 are rabbit, cat, dog, horse, camel, elephant. `state()` supplies a detached board to both players. No input event supplies a replacement board, a verdict or history count.

- `PLACE {player,square,rank}`: Gold places 8/2/2/2/1/1 pieces anywhere in ranks 1–2. Silver then places the same inventory in 7–8. Gold plays first.
- `STEP {player,from,to}`: one orthogonal step to an empty square. An adjacent stronger enemy freezes a piece unless it has an adjacent friend. An unforced rabbit cannot retreat.
- `PUSH {player,from,enemy,to}` and `PULL {player,from,enemy,to}`: `from` is the active stronger piece. `to` is the empty destination of the **first** step. Move the adjacent weaker enemy first for a push, or the active piece first for a pull. The second piece enters the vacated square. Both steps are one indivisible command, authorized against the starting position. Never split a pair across turns or share a step between actions. Forced rabbits may retreat. Resolve unsupported occupants of c3, f3, c6 and f6 immediately after **each** step, including the first. A sacrificed puller does not cancel the second step.
- `END {player}` commits one to four steps. Never automatically end the turn at a goal or elimination. An unchanged board is never a legal ending. In version 3 a third occurrence with the same next player is also illegal. A return to the initial board or a third occurrence **can** be an intermediate draft. If all four steps have been spent on an illegal ending, enter `revise`: only `UNDO` and `CANCEL` are permitted. There is no player handoff or victory check.
- `UNDO {player}` restores the preceding board, step usage, both capture annotations and occurrence count. Undo one ordinary step or one **whole** two-step push/pull. The chart stores at most four pre-action frames. Only the active player can undo. Refusals and worker replies do not create frames.
- `CANCEL {player}` discards the whole uncommitted draft, not previously committed play. Clear the stack on cancellation, resignation and accepted `END`, but never on a denied `END`. Undo and cancel append normal decisions without erasing journal evidence or changing the count of completed positions. Neither appears in exported score sheets. `RESIGN {player}` concedes. Sandbox forks, not player rewinds, represent historical takebacks.

In version 3 check the mover's goal, opponent's goal, opponent out of rabbits, mover out of rabbits, immobilization, then repetition-only loss, in that order. A completed game accepts no more commands.

## Trusted local boundary

The [two bindings](../examples/arimaa.bindings.json) have no external effects. Only the [local driver](../examples/arimaa/game.mjs) may resolve them. A continuation must use the current native actor's pending capture and generation, never accept an envelope from a player. The chart publishes the first full position only after setup. An action requests the count of prior completed positions matching its board. The chart requests `next: "either"` in version 1 and the **other** side otherwise. The worker counts the requested key; the chart decides whether `END` loses or is denied. Count exact board values (not piece identities or a lossy hash), not intermediate steps, cancellations, probes, rejected commands, or the discarded future of a fork.

After a nonwinning handoff the referee checks for a legal reply. It enumerates orthogonal candidates, applies them to disposable snapshots through the very same compiled chart and tries to end at each atomic boundary. Continue through a repeated or null intermediate board. At most four steps; identical boards with at least as much remaining credit have identical continuations. An infrastructure error is not evidence of immobilization. The referee never appends probes. The native journal records actual outcomes for deterministic offline replay. Reconstruct the exact position index from the retained prefix on a fork or import. This is a trusted local experiment: journal replay verifies the supplied outcomes, not the truth of an arbitrary worker's claim.
