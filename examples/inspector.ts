import { bookingHistory, orderHistory, proofHistory } from './histories.ts';
import { createInspector, describeError } from '../src/inspector/model.ts';
import { mount } from '../src/inspector/view.ts';

const status = document.getElementById('status')!;
const main = document.getElementById('inspector')!;

async function start() {
  if (!globalThis.crypto?.subtle?.digest || !Object.hasOwn || !Array.prototype.findLast) {
    throw new Error('Use a current browser with Web Crypto in a secure context. Local file support varies.');
  }
  status.textContent = 'Compiling local examples…';
  const sources = await Promise.all([bookingHistory(), orderHistory(), proofHistory()]);
  mount(createInspector(sources), main, status);
}

start().catch(error => {
  status.textContent = `Cannot start inspector: ${describeError(error)}`;
});
