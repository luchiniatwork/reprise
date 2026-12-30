// The server stores the next turn label after the last move. Do not strip a
// malformed interior line or an arbitrary final label from a normal score sheet.
export function archiveText(field) {
  const raw = field.replace(/(?:\\r)?\\n/g, '\n').trimEnd();
  const tail = /(?:^|\n)([1-9]\d*[wbgs])$/.exec(raw);
  const body = tail ? raw.slice(0, tail.index) : raw;
  return {
    text: body.replace(/^([1-9]\d*[wbgs]\s+)resign[ \t]*$/gm, '$1resigns'),
    cursor: tail?.[1] ?? null,
  };
}

// Extract the move list and optional rule-selection timestamp. Do not forward account details or chat to the journal.
export async function* moveLists(lines) {
  let width, column, timestamp, row = 0, start = 1, quoted = false, closed = false, field = '', fields = [];
  for await (const line of lines) {
    row++;
    if (!quoted && !line.trim()) { start = row + 1; continue; }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch !== '"') field += ch;
        else if (line[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (ch === '\t') {
        fields.push(field);
        field = '';
        closed = false;
      } else if (closed) throw new SyntaxError(`row ${start}: data after closing quote`);
      else if (ch === '"' && !field) quoted = true;
      else field += ch;
    }
    if (quoted) { field += '\n'; continue; }
    fields.push(field);
    if (width === undefined) {
      width = fields.length;
      const names = fields.map(name => name.trim().toLowerCase());
      column = names.indexOf('movelist');
      timestamp = names.indexOf('endts');
      if (timestamp !== names.lastIndexOf('endts')) throw new SyntaxError('duplicate endts column');
      if (column < 0 || names.lastIndexOf('movelist') !== column) {
        throw new SyntaxError(`row ${start}: expected one movelist column`);
      }
    } else {
      if (fields.length !== width) throw new SyntaxError(`row ${start}: wrong field count`);
      const entry = { row: start, text: archiveText(fields[column]).text };
      if (timestamp >= 0) entry.endts = Number(fields[timestamp]);
      yield entry;
    }
    fields = [];
    field = '';
    closed = false;
    start = row + 1;
  }
  if (quoted) throw new SyntaxError(`row ${start}: unterminated quoted field`);
  if (width === undefined) throw new SyntaxError('missing archive header');
}
