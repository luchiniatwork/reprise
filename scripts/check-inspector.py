"""Offline Chromium check. Run from the repository root after building the selected artifact."""
import argparse
import asyncio
import hashlib
import importlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.dont_write_bytecode = True
browser = importlib.import_module('inspector_chromium')


def fixtures(folder):
    def witness(name, rule, *source):
        result = subprocess.run(['bun', 'scripts/verify.mjs', *source, '--witness', rule, folder / name],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=False)
        assert result.returncode == 1 and (folder / name).is_file(), 'Expected a reproduced violation'

    witness('order.json', 'paid-before-shipping', '--demo', 'broken-order')
    witness('booking.json', 'reserved-has-id', '--demo', 'broken-booking')
    for demo in ('booking', 'order'):
        data = browser.client.parse((folder / f'{demo}.json').read_text())
        data['rule']['firstFailure']['transitions'] = ['/unverified-claim']
        (folder / f'edited-{demo}.json').write_text(json.dumps(data))
    with (folder / 'large.json').open('wb') as file:
        file.truncate(2 * 1024 * 1024 + 1)
    data = browser.client.parse((folder / 'order.json').read_text())
    markup = '<img src=x onerror=alert(1)>'
    request = {'start': {'machine': data['archive']['machine'], 'timeline': markup, 'input': {'customerId': 'C7'}},
               'companion': {'machine': data['companion']['machine'], 'properties': [
                   {'id': 'initial', 'when': True, 'assert': {'eq': ['$input.customerId', markup]}}]},
               'search': {'samples': [], 'maxStates': 1, 'maxDepth': 0, 'maxSteps': 0}}
    (folder / 'request.json').write_text(json.dumps(request))
    witness('initial.json', 'initial', folder / 'request.json')


class Walkthrough:
    def __init__(self, tab, folder):
        self.tab = tab
        self.folder = folder

    async def settled(self, expected):
        # A live kernel can take longer than the classic pipe client's five-second poll.
        deadline = time.monotonic() + 30
        while not await self.tab.evaluate('!q("main").inert && (' + expected + ')'):
            if time.monotonic() >= deadline:
                raise AssertionError('Timed out: ' + expected)
            await asyncio.sleep(.025)
        assert await self.tab.evaluate('layout()'), 'Labels, motion or 360px layout failed'

    async def key(self, name):
        code = 9 if name == 'Tab' else 13
        await self.tab.call('Input.dispatchKeyEvent', type='keyDown', key=name, code=name, windowsVirtualKeyCode=code,
                            text='' if name == 'Tab' else '\r')
        await self.tab.call('Input.dispatchKeyEvent', type='keyUp', key=name, code=name, windowsVirtualKeyCode=code)

    async def select(self, timeline):
        target = json.dumps(timeline)
        await self.tab.evaluate(f'choose({target})')
        await self.settled(f'selected({target}) && document.activeElement === picker()')

    async def click(self, name, expected):
        await self.tab.evaluate(f'button({json.dumps(name)}).click()')
        await self.settled(expected)

    async def file(self, name, expected):
        root = (await self.tab.call('DOM.getDocument'))['root']
        node = await self.tab.call('DOM.querySelector', nodeId=root['nodeId'], selector='input[type=file]')
        await self.tab.call('DOM.setFileInputFiles', nodeId=node['nodeId'], files=[str(self.folder / name)])
        await self.settled(f'has({json.dumps(expected)}) && !q("input[type=file]").value')

    async def count(self, minimum, total):
        await self.click('p0 ', '!!button("Fork r0") && q(".history [aria-current]") === document.activeElement')
        await self.click('Verify from r0', 'has("verified from r0 at p0 through p1 · 1 entries recomputed")')
        await self.click('Fork r0', 'focused("sandbox-controls-title") && !!button("Send COUNT")')
        assert await self.tab.evaluate('''picker().value.startsWith("sandbox/") && q(".history").children.length === 1
          && has("r0 · ready") && q('[name="COUNT.minimum"]').inputMode === "numeric"''')
        await self.tab.evaluate('q(\'[name="COUNT.minimum"]\').focus()')
        await self.tab.call('Input.insertText', text=str(minimum))
        await self.key('Enter')
        await self.settled('has("r1 · counted") && q(".history [aria-current]") === document.activeElement')
        assert await self.tab.evaluate(f'medals({minimum},{total})'), 'Changed COUNT did not match'
        await self.click('Verify from genesis', 'has("verified from genesis through p1 · 2 entries recomputed")')
        await self.click('Verify from r1', 'has("verified from r1 at p1 through p1 · 0 entries recomputed")')

    async def cedar(self):
        started = time.monotonic()
        await self.select('medals/m1')
        # The ASCII/integer fixture has the same canonical encoding in Python and Reprise.
        source = {'machine': browser.client.parse(Path('examples/medals.machine.json').read_text()),
                  'profile': 'reprise-core/1', 'bindings': {'format': 'bindings/1', 'workers': {}}}
        fingerprint = hashlib.sha256(json.dumps(source, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        assert await self.tab.evaluate('detail("Pinned definition").fingerprint') == 'sha256:' + fingerprint
        assert await self.tab.evaluate('medals(2,16) && !q("form")'), 'Expected read-only Cedar COUNT(2) = 16'
        print(f'First interactive Cedar selection: {time.monotonic() - started:.3f}s')
        started = time.monotonic()
        await self.count(3, 12)
        print(f'COUNT fork and replay round trip: {time.monotonic() - started:.3f}s')
        # A fresh input not present in either canned history must also be journaled and replay.
        await self.select('medals/m1')
        assert await self.tab.evaluate('medals(2,16) && !q("form")'), 'Source changed after COUNT(3)'
        await self.count(-1 - secrets.randbelow(1000000), 18)
        await self.select('medals/m1')
        assert await self.tab.evaluate('medals(2,16) && !q("form")'), 'Source changed after sandbox commands'
        await self.click('Verify from genesis', 'has("verified from genesis through p1 · 2 entries recomputed")')
        print('PASS Cedar source identity, COUNT, fresh forks, isolation and replay')

    async def witnesses(self):
        tab = self.tab
        await self.select('booking/b42')
        await self.key('Tab')
        assert await tab.evaluate('q("input[type=file]").matches(":focus-visible")')
        await self.file('edited-order.json', 'Could not verify')
        assert await tab.evaluate('!document.body.textContent.includes("unverified-claim") && has("confirmed")')
        await self.file('large.json', 'no larger than')
        assert await tab.evaluate('document.activeElement.type === "file" && has("confirmed")')
        await self.file('initial.json', 'first failure at p0/r0')
        assert await tab.evaluate('has("<img src=x") && !q("img") && has("No root transition") && !button("Fork")')
        print('PASS rejected tampering and oversize, text-only initialization failure, no p0 fork')
        await self.file('order.json', 'first failure at p1/r1')
        assert await tab.evaluate('''focused("failure-title") && selected("demo/broken-order/witness/0")
          && has('/machine/states/open/on/DISPATCHED') && has('previously accepted PAYMENT_RECEIVED') && !q('form')''')
        await self.key('Tab')  # companion details
        await self.key('Tab')
        assert await tab.evaluate('button("Fork before failure").matches(":focus-visible")')
        await self.key('Enter')
        await self.settled('focused("sandbox-controls-title")')
        await tab.evaluate('button("Send PAYMENT_RECEIVED").focus()')
        await self.key('Enter')
        await self.settled('has("r1 · open.readyToShip")')
        await tab.evaluate('button("Send DISPATCHED").focus()')
        await self.key('Enter')
        await self.settled('has("r2 · shipped") && !q("#failure-title")')
        await self.select('demo/broken-order/witness/0')
        await self.click('Verify from genesis', 'has("2 entries recomputed") && has("first failure at p1/r1") && !q("form")')
        await self.file('edited-booking.json', 'Could not verify')
        assert await tab.evaluate('''!document.body.textContent.includes("unverified-claim")
          && has("first failure at p1/r1") && document.activeElement.type === "file"''')
        await self.file('booking.json', 'first failure at p2/r2')
        assert await tab.evaluate('''focused("failure-title") && selected("demo/broken-booking/witness/0")
          && has("/machine/states/reserving/invoke/onError") && !q("form")''')
        await self.click('Fork before failure · p1/r1', 'focused("sandbox-controls-title") && !!button("Simulate success")')
        await tab.evaluate('''for (const i of button('Simulate success').form.querySelectorAll('input')) i.value = 'fake-R';
          button('Simulate success').focus()''')
        await self.key('Enter')
        await self.settled('has("r2 · reserved") && has("fake-R") && !!button("Send CONFIRM")')
        assert await tab.evaluate('''cause().recorded.receipt.reservationId === "fake-R"
          && detail("Private snapshot").actors[0].context.reservationId === "fake-R"''')
        await self.select('demo/broken-booking/witness/0')
        assert await tab.evaluate('''has('Simulated error') && !has('fake-R') && !q('form')
          && detail("Private snapshot").actors[0].context.reservationId === null''')
        print('PASS read-only evidence, pay first, simulate reservation, replay, labels, keyboard focus, 360px and reduced motion')


def artifact(lean):
    page = Path('build/examples') / ('inspector-lean.html' if lean else 'inspector.html')
    if not page.is_file() or page.is_symlink():
        sys.exit(f'Missing regular file {page}. Build the selected inspector first.')
    classic = page.with_name('inspector.html')
    if lean and classic.exists() and page.samefile(classic):
        sys.exit('Lean inspector must not alias the classic page')
    return page.resolve().as_uri()


async def check(tab, folder, lean, url):
    await tab.prepare(url)
    started = time.monotonic()
    navigation = await tab.call('Page.navigate', url=url)
    assert not navigation.get('errorText'), 'Inspector file navigation failed'
    # A load event alone does not mean the local kernel has initialized the demo journals.
    ready = '''document.querySelector('main:not([inert]) .history [aria-current]:enabled') !== null &&
      document.querySelector('[name=timeline]:enabled')?.value === 'booking/b42' &&
      document.querySelector('#status')?.textContent.includes('r4 · State: confirmed')'''
    while not await tab.evaluate(ready):
        if time.monotonic() - started > 120:
            raise AssertionError('Timed out waiting for Booking r4. Check local runtime startup.')
        await asyncio.sleep(.025)
    assert tab.requested and tab.navigated, 'Missing file request or navigation event'
    assert await tab.evaluate('location.href') == url
    assert await tab.evaluate('navigator.onLine === false'), 'Offline emulation is not active'
    print(f'Fresh file navigation to interactive Booking r4: {time.monotonic() - started:.3f}s', flush=True)
    if lean:
        assert await tab.evaluate('''!!document.querySelector('option[value="medals/m1"]') &&
          ![...document.scripts].some(s => s.src.endsWith('/inspector.js'))'''), 'Expected Lean, not classic'
    else:
        await tab.evaluate((browser.CLIENT / 'walkthrough.js').read_text())
        print('PASS README Booking, Order and Proof walkthrough')
    await tab.call('Emulation.setDeviceMetricsOverride', width=360, height=780, mobile=True, deviceScaleFactor=1)
    await tab.call('Emulation.setEmulatedMedia', features=[{'name': 'prefers-reduced-motion', 'value': 'reduce'}])
    controls = Path('scripts/inspector-controls.js').read_text()
    await tab.evaluate('const { q, has, button, picker, choose, layout, focused, selected, cause, detail, medals } = ' + controls)
    ui = Walkthrough(tab, folder)
    if lean:
        await ui.cedar()
    await ui.witnesses()
    assert await tab.evaluate('location.href') == url
    assert await tab.evaluate(r'''performance.getEntriesByType('resource').every(r =>
      /^(file:\/\/\/|blob:null\/|blob:file:\/\/\/|data:)/.test(r.name))''')
    assert not tab.worker_commands, 'Incomplete worker network guard setup'


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--lean', action='store_true', help='require the separate live Lean artifact')
    mode.add_argument('--preflight', action='store_true', help='check Chromium sandbox only, no inspector')
    parser.add_argument('chromium', help='absolute path to trusted Chromium, no extra flags')
    args = parser.parse_args()
    if not __debug__:
        sys.exit('Python assertions required')
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as scratch:
        folder = Path(scratch).resolve()
        if args.preflight:
            asyncio.run(browser.run(args.chromium, folder, None))
            return
        url = artifact(args.lean)
        if not os.getenv('VERIFIER_BUILD', '').strip():
            sys.exit('Set VERIFIER_BUILD to the exact source and toolchain identity')
        fixtures(folder)
        asyncio.run(browser.run(args.chromium, folder, lambda tab, path: check(tab, path, args.lean, url)))
        print('PASS offline file walkthrough:', 'Lean' if args.lean else 'classic')


if __name__ == '__main__':
    try:
        main()
    except (TimeoutError, subprocess.TimeoutExpired):
        sys.exit('Timed out during fixture generation, sandbox startup or walkthrough')
    except OSError:
        sys.exit('Check private temporary storage, local build, Bun and Chromium')
