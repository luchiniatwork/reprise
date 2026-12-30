import { Divergence, withLean } from '../../src/lean.ts';
import { arimaa } from './game.mjs';
import { RecordMismatch, replayRecord } from './replay.mjs';
import { classify, prepare, screen } from './screen.mjs';

// Only the normalized score sheet goes into the live game. Compare metadata
// after execution, never use it to decide the final move or worker response.
export async function nativeCheck(factory, row, period) {
  const parsed = prepare(row);
  if (!parsed.moves) return parsed;
  try {
    const state = await replayRecord(factory, parsed.text, `history/${period}/${row.row}`);
    return { ...classify(row, state, parsed.moves.at(-1).line), verified: true };
  } catch (error) {
    // Divergence.cause is the recorded command, not an Error chain.
    const issue = error instanceof Divergence ? error : error.cause ?? error;
    if (issue instanceof Divergence) return { status: 'divergence', detail: `journal position ${issue.position}` };
    if (!(issue instanceof RecordMismatch)) throw error;
    const line = Number(/^line (\d+):/.exec(error.message)?.[1]);
    // Only tag a historical candidate if the independent screen found the
    // same specific legacy conflict at the same move. Never turn it into a pass.
    const expected = screen(row, parsed);
    if (expected.status === 'historical' && line === expected.line &&
        (issue.message === expected.detail || (issue.message === 'movement' && expected.detail === 'third occurrence'))) {
      return { status: 'historical', detail: expected.detail, line };
    }
    return { status: issue.status, detail: issue.message, line };
  }
}

export function withReplay(run) {
  return withLean(async kernel => {
    const factory = await arimaa(kernel);
    return run((row, period) => nativeCheck(factory, row, period));
  });
}
