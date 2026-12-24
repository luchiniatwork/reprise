import { browserReader } from '../src/remote/http.ts';
import { activeLeaf, bookingProgress, RemoteError, type Filter, type Item, type Ref } from '../src/remote/wire.ts';

const bearer = document.querySelector<HTMLInputElement>('#bearer')!;
const query = document.querySelector<HTMLSelectElement>('#query')!;
const argument = document.querySelector<HTMLInputElement>('#argument')!;
const refresh = document.querySelector<HTMLButtonElement>('#refresh')!;
const disconnect = document.querySelector<HTMLButtonElement>('#disconnect')!;
const status = document.getElementById('status')!;
const rows = document.getElementById('rows')!;
const secure = location.protocol === 'https:' && window.top === window && window.isSecureContext;
let reader: ReturnType<typeof browserReader> | undefined;
let expiry: ReturnType<typeof setTimeout>, stale: ReturnType<typeof setTimeout>;

function clearResults(message: string) {
  clearTimeout(stale);
  rows.replaceChildren();
  status.textContent = message;
}
function stop(message = 'Disconnected. Results and credentials cleared.') {
  clearTimeout(expiry);
  reader?.close();
  reader = undefined;
  clearResults(message);
  bearer.value = argument.value = '';
  bearer.disabled = refresh.disabled = !secure;
  disconnect.disabled = true;
  query.disabled = argument.disabled = false;
  refresh.textContent = 'Read';
}
function render(item: Item) {
  const card = document.createElement('article');
  const heading = document.createElement('h3');
  heading.textContent = `${item.ref} · ${item.machine} v${item.version} · epoch ${item.epoch} · r${item.revision}`;
  card.append(heading);
  if (item.machine === 'booking') {
    const phase = bookingProgress(item);
    const summary = document.createElement('p');
    if (phase === 'needsReview') {
      summary.textContent = `Review required. Last confirmed recovery step: ${item.tags[0] ?? 'none'}.`;
    } else if (phase) {
      summary.textContent = `Recovery in progress: ${phase}. The seat shown is the original seat.`;
    } else if (activeLeaf(item, 'draft') && item.view.seatId === null) {
      summary.textContent = 'Draft. No seat selected.';
    }
    if (summary.textContent) card.append(summary);
  }
  const detail = document.createElement('pre');
  const { status, value, paths, tags, view } = item;
  detail.textContent = JSON.stringify({ status, value, paths, tags, view }, null, 2);
  card.append(detail);
  return card;
}
function filter(): Filter {
  switch (query.value) {
    case 'booking': return { machine: 'booking', showId: argument.value };
    case 'all': return { machine: 'Order' };
    case 'tag': return { machine: 'Order', tag: 'open' };
    case 'state': return { machine: 'Order', version: '2', state: 'open' };
    case 'proof': return { machine: 'Proof' };
    default: throw new RemoteError('invalid');
  }
}
async function read() {
  if (!secure || refresh.disabled) return;
  if (!reader) {
    try { reader = browserReader(bearer.value); }
    catch { stop('Enter a read-only bearer from this host.'); bearer.focus(); return; }
    bearer.value = '';
    bearer.disabled = true;
    expiry = setTimeout(() => stop('Session ended. Reconnect with a valid token.'), 120000);
  }
  const current = reader;
  query.disabled = argument.disabled = refresh.disabled = true;
  disconnect.disabled = false;
  clearResults('Loading authorized snapshots…');
  try {
    const items = query.value === 'ref' ? [await current.get(argument.value as Ref)] : await current.find(filter());
    if (current !== reader) return;
    rows.replaceChildren(...items.map(render));
    status.textContent = `${items.length} visible · read at ${new Date().toLocaleTimeString()} · snapshot only`;
    refresh.textContent = 'Refresh';
    query.disabled = argument.disabled = refresh.disabled = false;
    stale = setTimeout(() => clearResults('Stale. Refresh to read again.'), 30000);
    refresh.focus();
  } catch (error) {
    if (current !== reader) return;
    const code = error instanceof RemoteError ? error.code : 'offline';
    if (code === 'invalid') stop('Invalid query. Check the root ref or show ID and reconnect.');
    else if (['unauthenticated', 'forbidden', 'notFound'].includes(code)) {
      stop('Access expired, denied or root unavailable. Disconnected and cleared.');
    } else stop('Read failed or offline. Disconnected and cleared. Reconnect to refresh.');
    bearer.focus();
  }
}

if (secure) {
  document.getElementById('origin')!.textContent = location.origin;
  stop('Disconnected. Enter a read-only token and choose a query.');
  refresh.onclick = read;
  disconnect.onclick = () => { stop(); bearer.focus(); };
  query.onchange = () => {
    const root = query.value === 'ref';
    document.getElementById('argument-label')!.hidden = !root && query.value !== 'booking';
    document.getElementById('field')!.textContent = root ? 'Root ref' : 'Show ID';
    argument.placeholder = root ? 'booking/b42' : 'S9';
    argument.value = '';
    clearResults('Query changed. Read again.');
  };
  argument.oninput = () => clearResults('Query changed. Read again.');
  bearer.oninput = () => { disconnect.disabled = !bearer.value; };
  for (const input of [argument, bearer]) input.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) void read();
  };
  window.addEventListener('offline', () => stop('Offline. Reconnect to refresh.'));
  window.addEventListener('pagehide', () => stop());
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
}
