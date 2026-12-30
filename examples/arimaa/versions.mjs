// The official notes date the side-to-move change to a day. For the later
// change use Howdah's observed server cutover, not the announcement date.
// See specs/arimaa-history.md. Archive timestamps are Unix seconds.
const sideToMove = Date.parse('2005-05-28T00:00:00Z') / 1000;
const drawless = Date.parse('2008-06-18T18:50:00Z') / 1000;

export function archiveVersion(endts) {
  if (!Number.isSafeInteger(endts) || endts <= 0 || endts > 253402300799) return null;
  if (endts < sideToMove) return '1';
  return endts < drawless ? '2' : '3';
}
