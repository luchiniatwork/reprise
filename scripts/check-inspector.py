"""Offline-only Chromium check. Run from the repository root after bun run build."""
import asyncio
import importlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

# Reuse the pipe client and existing README walkthrough, not the host or HTTPS driver.
sys.dont_write_bytecode = True
CLIENT = Path('formal/lean/host/client').resolve()
sys.path.insert(0, str(CLIENT))
client = importlib.import_module('browser')


def fixtures(folder):
    def witness(name, rule, *source):
        result = subprocess.run(['bun', 'scripts/verify.mjs', *source, '--witness', rule, folder / name],
                                stdout=subprocess.DEVNULL, check=False)
        assert result.returncode == 1 and (folder / name).is_file(), 'Expected a reproduced violation'

    witness('order.json', 'paid-before-shipping', '--demo', 'broken-order')
    witness('booking.json', 'reserved-has-id', '--demo', 'broken-booking')
    data = client.parse((folder / 'order.json').read_text())
    data['rule']['firstFailure']['transitions'] = ['/unverified-claim']
    (folder / 'edited.json').write_text(json.dumps(data))
    with (folder / 'large.json').open('wb') as file:
        file.truncate(2 * 1024 * 1024 + 1)
    markup = '<img src=x onerror=alert(1)>'
    request = {'start': {'machine': data['archive']['machine'], 'timeline': markup, 'input': {'customerId': 'C7'}},
               'companion': {'machine': data['companion']['machine'], 'properties': [
                   {'id': 'initial', 'when': True, 'assert': {'eq': ['$input.customerId', markup]}}]},
               'search': {'samples': [], 'maxStates': 1, 'maxDepth': 0, 'maxSteps': 0}}
    (folder / 'request.json').write_text(json.dumps(request))
    witness('initial.json', 'initial', folder / 'request.json')


async def check(tab, folder):
    target = await tab.call('Target.createTarget', url='about:blank')
    tab.session = (await tab.call('Target.attachToTarget', targetId=target['targetId'], flatten=True))['sessionId']
    await tab.call('Network.enable')
    await tab.call('Network.setBlockedURLs', urls=['http:*', 'https:*', 'ws:*', 'wss:*'])
    await tab.call('Page.navigate', url=Path('build/examples/inspector.html').resolve().as_uri())
    await tab.until('!!document.querySelector(".history")')
    await tab.evaluate((CLIENT / 'walkthrough.js').read_text())
    print('PASS README Booking, Order and Proof walkthrough')
    await tab.call('Emulation.setDeviceMetricsOverride', width=360, height=780, mobile=True, deviceScaleFactor=1)
    await tab.call('Emulation.setEmulatedMedia', features=[{'name': 'prefers-reduced-motion', 'value': 'reduce'}])
    await tab.evaluate('''
      const q = s => document.querySelector(s), has = text => document.body.innerText.includes(text);
      const button = text => [...document.querySelectorAll('button')].find(b => b.innerText.startsWith(text));
      const choose = id => { const s = q('[name=timeline]'); s.value = id; s.dispatchEvent(new Event('change')); };
      const layout = () => document.body.scrollWidth <= innerWidth && matchMedia('(prefers-reduced-motion: reduce)').matches
        && [...document.querySelectorAll('input,select')].every(i => i.labels.length);
      choose('booking/b42');
    ''')

    async def key(name):
        code = 9 if name == 'Tab' else 13
        await tab.call('Input.dispatchKeyEvent', type='keyDown', key=name, code=name, windowsVirtualKeyCode=code,
                       text='' if name == 'Tab' else '\r')
        await tab.call('Input.dispatchKeyEvent', type='keyUp', key=name, code=name, windowsVirtualKeyCode=code)

    async def select(name, expected):
        root = (await tab.call('DOM.getDocument'))['root']
        node = await tab.call('DOM.querySelector', nodeId=root['nodeId'], selector='input[type=file]')
        await tab.call('DOM.setFileInputFiles', nodeId=node['nodeId'], files=[str(folder / name)])
        await tab.until('!q("main").inert && has(' + json.dumps(expected) + ')')
        assert await tab.evaluate('layout() && !q("input[type=file]").value')

    await key('Tab')
    assert await tab.evaluate('q("input[type=file]").matches(":focus-visible")')
    await select('edited.json', 'Could not verify')
    assert await tab.evaluate('!document.body.textContent.includes("unverified-claim") && has("confirmed")')
    await select('large.json', 'no larger than')
    assert await tab.evaluate('document.activeElement.type === "file" && has("confirmed")')
    await select('initial.json', 'first failure at p0/r0')
    assert await tab.evaluate('has("<img src=x") && !q("img") && has("No root transition") && !button("Fork")')
    print('PASS rejected tampering and oversize, text-only initialization failure, no p0 fork')
    await select('order.json', 'first failure at p1/r1')
    assert await tab.evaluate('''document.activeElement.getAttribute('aria-labelledby') === 'failure-title'
      && has('/machine/states/open/on/DISPATCHED') && has('previously accepted PAYMENT_RECEIVED') && !q('form')''')
    await key('Tab')  # companion details
    await key('Tab')
    assert await tab.evaluate('button("Fork before failure").matches(":focus-visible")')
    await key('Enter')
    assert await tab.evaluate('document.activeElement.getAttribute("aria-labelledby") === "sandbox-controls-title"')
    await tab.evaluate('button("Send PAYMENT_RECEIVED").focus()')
    await key('Enter')
    await tab.evaluate('button("Send DISPATCHED").focus()')
    await key('Enter')
    assert await tab.evaluate('layout() && has("r2 · shipped") && !q("#failure-title")')
    await tab.evaluate('choose("demo/broken-order/witness/0"); button("Verify from genesis").click()')
    assert await tab.evaluate('has("2 entries recomputed") && has("first failure at p1/r1") && !q("form")')
    await select('booking.json', 'first failure at p2/r2')
    assert await tab.evaluate('has("/machine/states/reserving/invoke/onError") && !q("form")')
    await tab.evaluate('''button('Fork before failure · p1/r1').click();
      for (const i of button('Simulate success').form.querySelectorAll('input')) i.value = 'fake-R';
      button('Simulate success').focus()''')
    await key('Enter')
    assert await tab.evaluate('layout() && has("r2 · reserved") && has("fake-R") && !!button("Send CONFIRM")')
    await tab.evaluate('choose("demo/broken-booking/witness/0")')
    assert await tab.evaluate('''has('Simulated error') && !has('fake-R') && !q('form') && layout()
      && performance.getEntriesByType('resource').every(r => r.name.startsWith('file:'))''')
    print('PASS read-only evidence, pay first, simulate reservation, replay, labels, keyboard focus, 360px and reduced motion')


async def run(folder):
    fixtures(folder)
    chrome = await asyncio.create_subprocess_exec('bash', '-c', 'exec "$@" 3<&0 4>&1 >/dev/null', '_',
        *sys.argv[1:], '--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-extensions',
        '--disable-sync', '--disable-background-networking', '--disable-gpu', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND', '--user-data-dir=' + str(folder / 'profile'), 'about:blank',
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=1024 * 1024)
    try:
        await check(client.Browser(chrome), folder)
    except asyncio.IncompleteReadError:
        sys.exit('Chromium closed the debugger pipe. Check the executable and browser sandbox support.')
    finally:
        assert chrome.stdin
        chrome.stdin.close()
        await chrome.wait()


if __name__ == '__main__':
    if len(sys.argv) < 2 or not os.getenv('VERIFIER_BUILD') or not __debug__:
        sys.exit('Set VERIFIER_BUILD and run python3 scripts/check-inspector.py /path/to/chromium')
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as scratch:
        asyncio.run(asyncio.wait_for(run(Path(scratch).resolve()), 45))
