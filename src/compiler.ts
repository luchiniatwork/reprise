import { type CompileResult } from './contract.ts';
import { Invalid, canonical, compare, manifest } from './compiler/data.ts';
import { definition } from './compiler/definition.ts';

export async function compile(machine: unknown, bindings: unknown = { format: 'bindings/1', workers: {} }): Promise<CompileResult> {
  try {
    // Capture the entire authored tree before compilation yields or applies defaults.
    const source = JSON.parse(canonical({ machine, bindings }));
    return { ok: true, definition: await definition(source.machine, manifest(source.bindings)) };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    const diagnostics = error.diagnostics.sort((a, b) => compare(a.path, b.path) || compare(a.code, b.code));
    return { ok: false, diagnostics };
  }
}
