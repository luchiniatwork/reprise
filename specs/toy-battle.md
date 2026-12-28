# Toy Battle: Castle Field

Local, two-player example based on the supplied English rules (pp. 2–6), player aid and board photo. No other terrain. Both kernels compile the same [hand-authored chart](../examples/toy-battle.machine.json) and [worker schema](../examples/toy-battle.bindings.json) directly. It uses [bounded value operations](core.md#bounded-value-operations), not a generator or game-specific runtime. [Run the simulation](../examples/toy-battle/README.md).

## Setup and board

The trusted dealer shuffles 24 physical tiles per colour and supplies the first 20 as `red0`…`red19` and `blue0`…`blue19`; the four absent tiles per side are boxed. IDs 0–23 are red, 24–47 blue; within each colour, three consecutive copies per strength, starting with Kwak (0). `redStarts` is a fair coin. `castles` enables retreats (false for the introductory variant). Bad shapes fail initialization; duplicate or wrong-colour deals settle in `badDeal`, not a game. Deal 3 to the starter and 4 to the other player. Rack and reserve order are private. The public view is a summary, not a player authentication or hidden-hand transport.

Looking down the photo from red to blue, L/R mean photo left/right for **both** players. Each side has two gates next to its HQ, two inner bases and two outer castles. Each gate links to its inner base. Each inner links to its castle, near bridge and centre bridge. Each castle links to its near bridge. No horizontal river paths. The three bridges are shared. The [test oracle](../examples/toy-battle/board.mjs) transcribes these paths separately. Each outer triangle pays 1, each river diamond 2, each five-base home region 3. HQs are not bases. Total 14, objective 7 each.

The public integer `slot` indexes the chart’s `tops` vector. Bridges left, centre, right are 0–2; red castles L/R 3–4, blue castles L/R 5–6. Slots 7–10 (red) and 11–14 (blue) are gate L, inner L, gate R, inner R. Red HQ is 15, blue HQ 16. `paths` stores unordered pairs. The chart grows the set connected to the active HQ one edge at a time until no new friendly bases can be added. If neither gate can be occupied, only Hook can play beyond them. In a live position at least one base must be empty or friendly for Hook: occupying every base would already have awarded all 14 medals.

## Commands and timing

Every command includes `player` (`red` or `blue`), which must match the active player. A turn is `DRAW` (up to two, limited by reserve and eight rack slots) or `PLACE` with `tile` ID and `slot` index. Only rack tiles are playable. Follow paths from your HQ through your visible tops to the destination. Hook (4) ignores connectivity only on bases. You can cover your own tiles freely; to cover an opponent you need strictly greater strength or a Kwak on either side. No stack limit except physical supply. Only the top tile occupies a base.

Capture of the opposing HQ ends play immediately. After **every** board change, including uncovering a tile, award all newly completed regions to their occupiers, even off-turn or disconnected. Claims are permanent. Check the objective before any further effect. Otherwise:

- Kwak, Hook and Roxy (7) need no further choice. For Skully (1) and Star (6), `USE` draws up to two or one respectively. Cap’n (2) permits another `PLACE`, recursively. Jumbo (3) permits `DISCARD` with `slot` of an adjacent visible enemy.
- XB-42 (5) `USE` invokes `random.index@1` with the opposing rack size. Only a trusted `done` supplies a uniform zero-based index, never a player. Error or out-of-range results retry with a new generation. Discards are faceup and never recycled.
- After all troop effects, `RETREAT` specifies `source` (the triggering tile ID) and `slot` (a different visible friendly tile to return). Never exceed eight. Where the aid specifies no order, the player chooses among visible triggers in any order, once per placement; a covered trigger cannot be used while hidden. Returning a tile does not reapply its effects. `SKIP` declines the current optional troop effect or all remaining retreats. Choices with no valid target are bypassed.
- Switch players only after resolution. If the next player can neither draw nor place, higher score wins; ties go to the opponent of the blocked player. No pass, forced draw, or arbitrary turn limit. A simulation budget exhaustion is a test failure, not a game result.
