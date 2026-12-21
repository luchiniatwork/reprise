import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { withClient } from './client.mjs';
import { runCases } from './parity.mjs';

try {
  const { values } = parseArgs({
    options: {
      booking: { type: 'boolean' },
      'compiled-input': { type: 'boolean' },
      binary: { type: 'string', default: resolve(import.meta.dir, '../.lake/build/bin/reprise') },
    },
  });
  const { booking, 'compiled-input': compiledInput, binary } = values;
  const counts = await withClient([resolve(binary)], request => runCases(request, { booking, compiledInput }));
  const mode = compiledInput
    ? `TypeScript compiled input; native compilation not tested; ${counts.excludedNegatives} negative cases excluded`
    : `${counts.compiles} native compile checks`;
  console.log(`${booking ? 'Booking' : 'Corpus'}: ${counts.cases} cases, ${counts.turns} turns, ${counts.decisions} decisions; ${mode}.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
