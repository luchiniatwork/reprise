# Arimaa notation records

The [record chart](../examples/arimaa-record.cedar.json) checks the **sequence of a score sheet**, not whether the moves are legal on a board. For actual gameplay and legal replay use the [two-player game](arimaa.md). The notation chart is a reader for the public [game and position notation](https://arimaa.com/arimaa/learn/notation.html). It does not infer a winner or validate a result tag. See the [rules](https://arimaa.com/arimaa/learn/rulesIntro.html) and [Arimaa Public License](https://arimaa.com/arimaa/license/).

## Input boundary

The [notation reader](../examples/arimaa/notation.mjs) accepts tag lines, delimited multiline values, and one numbered record per line. It preserves case-sensitive piece codes and the exact ordering of movement and `x` annotations. A removal annotates a preceding step and does not count toward the four-step notation limit. Legacy `w`/`b` and White/Black tags normalize to `g`/`s` and Gold/Silver. The `...` placeholders in examples are not valid tokens.

Feed only parsed lines to Reprise as `LINE` events. Each carries `number`, `side`, `kind` and `text` (normalized body). Text is evidence, not code. The chart starts at `1g`. It expects placements on the first numbered pair, then step lists. Gold is followed by silver at the same number; silver is followed by gold at the next number. `takeback` consumes the expected label and returns to the preceding one without deleting history. Reject underflow at `1g`. `resigns` and `lost` end the record. A nonempty prefix need not contain a terminal marker. An out-of-sequence or post-terminal line must not advance the checkpoint. Report the first failure at its source line.

Position diagrams are a separate input. Preserve the numbered header and any prior steps, read ranks 8 to 1, and return squares by coordinate. Empty squares can be blank or use `x`/`X` in the four marker locations. A diagram is not a journal or evidence of earlier turns.

## Local checks

Run from the repository root after the [Lean and Cedar build](../formal/lean/cedar/README.md#build-and-try-it) and [authoring setup](../formal/lean/cedar/README.md#author-expressions).

```sh
bun examples/arimaa/check.mjs game path/to/record.txt
bun examples/arimaa/check.mjs position path/to/position.txt
bun examples/arimaa/check.mjs archive path/to/month.tsv
bun test tests/arimaa-record.test.mjs
bun formal/lean/tests/arimaa-record.mjs
```

The [archive](https://arimaa.com/arimaa/download/gameData/) listing returns HTTP 403, but [named files](arimaa-history.md) are downloadable. The [CLI](../examples/arimaa/check.mjs) targets **extracted** tab-separated files with a header and a `movelist` column. It accepts literal `\n` separators or quoted multiline fields, strips the archive cursor and accepts historical `resign`. For strict cursor checks, outcome comparison and per-record diagnostics, use the [historical runner](arimaa-history.md#run). The checker reads one row at a time, reports row and move line rather than player metadata, and stops on the first failure. It does not download or unpack files.
