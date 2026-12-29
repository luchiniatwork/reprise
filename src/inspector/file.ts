export const MAX_MIB = 2;

// JSON.parse checks the grammar but loses duplicate members and rounds numbers.
// Check those tokens too, including differently escaped spellings of the same key.
function parseAndVerify<T>(text: string, verify: (value: unknown) => Promise<T>) {
  const value = JSON.parse(text);
  const levels: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*:?|[{}[\]]|-?\d[\d.eE+-]*/g)) {
    if (token === '{' || token === '[') {
      if (levels.push(new Set()) > 128) throw new Error('Too deeply nested');
    } else if (token === '}' || token === ']') levels.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = levels.at(-1)!;
      if (keys.has(key)) throw new Error('Duplicate key');
      keys.add(key);
    } else if (token[0] !== '"' && !/^-?\d+$/.test(token)) throw new Error('Expected an integer literal');
  }
  return verify(value);
}

export async function openFile<T>(file: Blob, verify: (value: unknown) => Promise<T>) {
  if (file.size > MAX_MIB * 1024 * 1024) throw new Error(`Choose a file no larger than ${MAX_MIB} MiB.`);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    return await parseAndVerify(text, verify);
  } catch {
    // Even syntax, compilation and divergence diagnostics can contain private data.
    throw new Error('Could not verify this file. Choose a trusted counterexample JSON file from --witness.');
  }
}
