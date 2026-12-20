import { PROFILE, type CompileResult } from './contract.ts';
import { Invalid, canonical, compare, manifest } from './compiler/data.ts';
import { definition, fingerprint } from './compiler/definition.ts';

export async function compile(machine: unknown, bindings: unknown = { format: 'bindings/1', workers: {} }): Promise<CompileResult> {
  try {
    // Snapshot the authored tree before applying defaults. Parsing the same bytes we hash
    // also normalizes negative zero and detaches every result from the caller's objects.
    const json = canonical({ profile: PROFILE, machine, bindings });
    const source: { machine: unknown; bindings: unknown } = JSON.parse(json);
    const data = definition(source.machine, manifest(source.bindings));
    return { ok: true, definition: { ...data, fingerprint: await fingerprint(json) } };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    const diagnostics = error.diagnostics.sort((a, b) => compare(a.path, b.path) || compare(a.code, b.code));
    return { ok: false, diagnostics };
  }
}
