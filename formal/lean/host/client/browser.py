"""Optional headless check. Use a trusted Chromium binary, no extensions or other tabs."""
import asyncio
import base64
import hashlib
import http.client
import json
import os
import ssl
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from init import provision

HOST = '127.0.0.1'
BUILD = Path('build/examples').resolve()


async def pipe(reader, writer):
    try:
        while chunk := await reader.read(16384):
            writer.write(chunk)
            await writer.drain()
    finally:
        writer.close()


def certificate(folder):
    cert, key = folder / 'cert.pem', folder / 'key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-subj', '/CN=localhost', '-addext', f'subjectAltName=IP:{HOST}',
                    '-keyout', key, '-out', cert], check=True, stderr=subprocess.DEVNULL)
    pub = subprocess.check_output(['openssl', 'x509', '-in', cert, '-pubkey', '-noout'])
    der = subprocess.check_output(['openssl', 'pkey', '-pubin', '-outform', 'der'], input=pub)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    return ctx, base64.b64encode(hashlib.sha256(der).digest()).decode()


def parse(data):
    try:
        return json.loads(data)
    except ValueError:
        raise AssertionError('Invalid fixture or debugger response') from None


def seed(port, token):
    create = parse(Path('specs/protocol/v1/positive.json').read_text())['Request']['booking']
    conn = http.client.HTTPConnection(HOST, port, timeout=5)
    conn.request('POST', '/v1/actors', json.dumps(create), {
        'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
    assert conn.getresponse().status == 200
    conn.close()


def recover(state, driver, review):
    # Before starting Native only. No browser request invokes this driver.
    policy = state / 'policy.json'
    records = parse(policy.read_text())
    for record in records:
        record['tenant'] = 't'
    policy.write_text(json.dumps(records))
    operations = ['seed', 'fence', 'step'] + (['refuse'] if review else ['step', 'step'])
    for op in operations:
        subprocess.run([driver, state, op, '1000' if op in ('seed', 'fence') else '90000'],
                       check=True, timeout=10, stdout=subprocess.DEVNULL)
    frames = parse(Path('specs/protocol/v1/positive.json').read_text())['ServerFrame']
    return frames['review' if review else 'draft']['item']


class Browser:
    def __init__(self, proc):
        self.proc = proc
        self.seq = 0
        self.session = None

    async def send(self, method, **params):
        self.seq += 1
        msg = {'id': self.seq, 'method': method, 'params': params}
        if self.session:
            msg['sessionId'] = self.session
        self.proc.stdin.write(json.dumps(msg).encode() + b'\0')
        await self.proc.stdin.drain()
        return self.seq

    async def call(self, method, **params):
        seq = await self.send(method, **params)
        while True:
            packet = await self.proc.stdout.readuntil(b'\0')
            message = parse(packet[:-1])
            if message.get('id') == seq:
                if 'error' in message:
                    raise AssertionError(method)
                return message['result']
            if message.get('method') == 'Fetch.requestPaused':
                # Only static build files are supplied by DevTools. POSTs use real HTTPS.
                event = message['params']
                name = event['request']['url'].split('/')[-1]
                assert name in ('inspector-remote.html', 'inspector-remote.js')
                body = base64.b64encode((BUILD / name).read_bytes()).decode()
                mime = 'text/html' if name.endswith('.html') else 'text/javascript'
                await self.send('Fetch.fulfillRequest', requestId=event['requestId'], responseCode=200,
                                responseHeaders=[{'name': 'Content-Type', 'value': mime + '; charset=utf-8'}], body=body)

    async def evaluate(self, expression):
        reply = await self.call('Runtime.evaluate', expression=expression, returnByValue=True)
        if 'exceptionDetails' in reply:
            raise AssertionError('Browser assertion failed: ' + expression[:100])
        return reply['result'].get('value')

    async def until(self, expression):
        for _ in range(200):
            if await self.evaluate(expression):
                return
            await asyncio.sleep(.025)
        raise AssertionError('Timed out: ' + expression)

    async def check_item(self, item):
        if not item:
            return
        assert await self.evaluate('rows.querySelectorAll("article").length') == 1
        assert await self.evaluate('rows.querySelector("h3").innerText') == (
            f'booking/b42 · booking v1 · epoch {item["epoch"]} · r{item["revision"]}')
        assert await self.evaluate('JSON.parse(rows.querySelector("pre").textContent)') == {
            k: item[k] for k in ('status', 'value', 'paths', 'tags', 'view')}
        summary = await self.evaluate('rows.querySelector("p").textContent')
        assert summary == ('Draft. No seat selected.' if item['epoch'] == '2' else
                           'Review required. Last confirmed recovery step: released.')
        assert await self.evaluate('!rows.querySelector("button,input,a") && document.body.scrollWidth <= innerWidth')

    async def walkthrough(self, origin, token, expected):
        target = await self.call('Target.createTarget', url='about:blank')
        self.session = (await self.call('Target.attachToTarget', targetId=target['targetId'], flatten=True))['sessionId']
        await self.call('Page.navigate', url=(BUILD / 'inspector.html').as_uri())
        await self.until('!!document.querySelector(".history")')
        await self.evaluate((Path(__file__).parent / 'walkthrough.js').read_text())
        print('PASS offline Booking, Order and Proof inspector walkthrough')
        await self.call('Emulation.setDeviceMetricsOverride', width=360, height=780, mobile=True, deviceScaleFactor=1)
        await self.call('Emulation.setEmulatedMedia', features=[{'name': 'prefers-reduced-motion', 'value': 'reduce'}])
        await self.call('Fetch.enable', patterns=[{'urlPattern': origin + '/inspector-remote.' + ext}
                                                  for ext in ('html', 'js')])
        await self.call('Page.navigate', url=origin + '/inspector-remote.html')
        await self.until('document.querySelector("#bearer")?.disabled === false')
        assert await self.evaluate('''[...document.querySelectorAll('input,select')].every(i=>i.labels.length)
           && matchMedia('(prefers-reduced-motion: reduce)').matches && document.body.scrollWidth <= innerWidth''')
        await self.evaluate('bearer.focus()')
        await self.call('Input.insertText', text=token)
        await self.evaluate('document.getElementById("argument").value="booking/b42"; refresh.focus()')
        await self.call('Input.dispatchKeyEvent', type='keyDown', key='Enter', code='Enter', text='\r', windowsVirtualKeyCode=13)
        await self.call('Input.dispatchKeyEvent', type='keyUp', key='Enter', windowsVirtualKeyCode=13)
        await self.until('!refresh.disabled')
        assert await self.evaluate('''rows.innerText.includes('booking/b42') && !rows.innerText.includes('C7')
          && !bearer.value && document.activeElement === refresh && document.body.scrollWidth <= innerWidth''')
        await self.check_item(expected)
        await self.call('Emulation.setVirtualTimePolicy', policy='advance', budget=31000)
        await self.until('document.getElementById("status").textContent.includes("Stale")')
        assert await self.evaluate('!rows.innerText')
        await self.evaluate('refresh.click()')
        await self.until('rows.innerText.includes("booking/b42")')
        await self.evaluate('query.value="booking";query.onchange();document.getElementById("argument").value="S9";refresh.click()')
        await self.until('rows.innerText.includes("booking/b42")')
        await self.check_item(expected)
        await self.evaluate('query.value="all";query.onchange();refresh.click()')
        await self.until('document.getElementById("status").textContent.includes("denied")')
        assert await self.evaluate('!rows.innerText && !bearer.value && !bearer.disabled && disconnect.disabled')
        await self.evaluate('bearer.focus()')
        await self.call('Input.insertText', text=token)
        await self.evaluate('query.value="ref";query.onchange();document.getElementById("argument").value="booking/b42";refresh.click();disconnect.click()')
        await asyncio.sleep(.1)
        assert await self.evaluate('!rows.innerText && !bearer.value && !bearer.disabled && !localStorage.length && !sessionStorage.length')
        print('PASS same-origin HTTPS get, stale, refresh, find, denial, disconnect, labels, mobile width and reduced motion')


async def run(folder, chromium, driver=None, review=False):
    state = provision(folder)
    expected = recover(state, driver, review) if driver else None
    records = {x['principal']: x['token'] for x in parse((state / 'policy.json').read_text())}
    ctx, pin = certificate(folder)

    # Test-only TLS termination: no HTTP parsing, authentication or routing.
    async def relay(reader, writer):
        upstream, target = await asyncio.open_connection(HOST, port)
        await asyncio.gather(pipe(reader, target), pipe(upstream, writer), return_exceptions=True)

    async with await asyncio.start_server(relay, HOST, 0, ssl=ctx) as listener:
        origin = f'https://{HOST}:{listener.sockets[0].getsockname()[1]}'
        host = await asyncio.create_subprocess_exec(sys.argv[1], state, '0', origin, stdout=asyncio.subprocess.PIPE)
        try:
            assert host.stdout
            port = int((await host.stdout.readline()).split()[1])
            if not driver:
                seed(port, records['phone'])
            # Chromium CDP on inherited pipes only. No listening debugger or shared profile.
            chrome = await asyncio.create_subprocess_exec('bash', '-c', 'exec "$@" 3<&0 4>&1 >/dev/null', '_',
                *chromium, '--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-extensions',
                '--disable-sync', '--disable-background-networking', '--disable-gpu', '--no-proxy-server',
                '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + str(folder / 'profile'),
                '--ignore-certificate-errors-spki-list=' + pin, 'about:blank', stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=1024 * 1024)
            try:
                await Browser(chrome).walkthrough(origin, records['inspector'], expected)
                if expected:
                    print('PASS read-only Booking', expected['value'][0], 'epoch', expected['epoch'], 'r' + expected['revision'])
            finally:
                assert chrome.stdin
                chrome.stdin.close()
                await chrome.wait()
        finally:
            host.terminate()
            assert await host.wait() == 0


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Assertions required')
    os.umask(0o077)
    recovery = sys.argv[2] == '--recovery'
    driver = sys.argv[3] if recovery else None
    chromium = sys.argv[4:] if recovery else sys.argv[2:]
    for review in ([False, True] if recovery else [False]):
        with tempfile.TemporaryDirectory() as scratch:
            asyncio.run(asyncio.wait_for(run(Path(scratch).resolve(), chromium, driver, review), 45))
