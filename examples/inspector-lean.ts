// The UI is transport-independent. The trusted local host supplies a live Lean client.
import type { LeanClient } from '../src/lean.ts';
import { createLeanInspector } from '../src/inspector/lean.ts';
import { mount } from '../src/inspector/view.ts';
import { examples } from './lean-histories.ts';

export async function mountLean(kernel: LeanClient, main: HTMLElement, status: HTMLElement) {
  const sources = await examples(kernel);
  const app = await createLeanInspector(kernel, Object.values(sources));
  mount(app, main, status);
  return app;
}
