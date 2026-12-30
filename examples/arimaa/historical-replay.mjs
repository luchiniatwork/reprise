import { Divergence, withLean } from '../../src/lean.ts';
import { catalog } from './game.mjs';
import { archiveVersion } from './versions.mjs';
import { RecordMismatch, replayRecord } from './replay.mjs';
import { classify, prepare } from './screen.mjs';

// Only the normalized score sheet goes into the live game. Compare metadata
// after execution, never use it to decide the final move or worker response.
export async function nativeCheck(factory, row, period) {
  const parsed = prepare(row);
  if (!parsed.moves) return parsed;
  if (factory.version !== archiveVersion(row.endts)) throw new Error('Wrong Arimaa rules for timestamp');
  try {
    const state = await replayRecord(factory, parsed.text, `history/${period}/${row.row}`);
    return { ...classify(row, state, parsed.moves.at(-1).line), verified: true };
  } catch (error) {
    // Divergence.cause is the recorded command, not an Error chain.
    const issue = error instanceof Divergence ? error : error.cause ?? error;
    if (issue instanceof Divergence) return { status: 'divergence', detail: `journal position ${issue.position}` };
    if (!(issue instanceof RecordMismatch)) throw error;
    const line = Number(/^line (\d+):/.exec(error.message)?.[1]);
    return { status: issue.status, detail: issue.message, line };
  }
}

export function withReplay(run) {
  return withLean(async kernel => {
    const load = catalog(kernel);
    return run(async (row, period) => {
      const version = archiveVersion(row.endts);
      if (!version) return prepare(row);
      return nativeCheck(await load(version), row, period);
    });
  });
}
