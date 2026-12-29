// Regression tripwire for Bun, not a security sandbox. Load before the clients.
// Data, evidence contracts and the shared divergence class are not engines.
import { plugin } from 'bun';

plugin({
  name: 'no-ts-engine',
  setup(builder) {
    const filter = /\/src\/(?!(?:compiler\/data|runtime\/divergence|verification\/contract)\.ts$)(?:compiler|core|runtime|verification|recovery)(?:\.ts$|\/)/;
    builder.onLoad({ filter }, ({ path }) => {
      throw new Error(`TS engine dependency: ${path.split('/src/').at(-1)}`);
    });
  },
});
