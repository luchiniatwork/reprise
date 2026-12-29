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
from contextlib import asynccontextmanager
from pathlib import Path

sys.dont_write_bytecode = True
browser = importlib.import_module('inspector_chromium')


NAVIGATION_SECONDS = 120
ACTION_SECONDS = 30


@asynccontextmanager
async def deadline(seconds, stage):
    started = time.monotonic()
    try:
        async with asyncio.timeout(seconds):
            yield started
            # A synchronous reply can monopolize the loop past its cancellation callback.
            if time.monotonic() - started >= seconds:
                raise TimeoutError
    except TimeoutError:
        raise AssertionError('Timed out: ' + stage) from None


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

    async def settled(self, expected, action=None):
        # One budget: dispatch, wait for the live kernel, then inspect the rendered UI.
        async with deadline(ACTION_SECONDS, expected):
            if action is not None:
                await action
            while not await self.tab.evaluate('!q("main").inert && (' + expected + ')'):
                await asyncio.sleep(.025)
            assert await self.tab.evaluate('layout()'), 'Labels, motion or 360px layout failed'

    async def key(self, name, expected, *, setup=None, text=None):
        async def dispatch():
            if setup:
                await self.tab.evaluate(setup)
            if text is not None:
                await self.tab.call('Input.insertText', text=text)
            code = 9 if name == 'Tab' else 13
            await self.tab.call('Input.dispatchKeyEvent', type='keyDown', key=name, code=name, windowsVirtualKeyCode=code,
                                text='' if name == 'Tab' else '\r')
            await self.tab.call('Input.dispatchKeyEvent', type='keyUp', key=name, code=name, windowsVirtualKeyCode=code)

        await self.settled(expected, dispatch())

    async def select(self, timeline, expected='true'):
        target = json.dumps(timeline)
        await self.settled(f'selected({target}) && document.activeElement === picker() && ({expected})',
                           self.tab.evaluate(f'choose({target})'))

    async def click(self, name, expected):
        await self.settled(expected, self.tab.evaluate(f'button({json.dumps(name)}).click()'))

    async def file(self, name, message, expected):
        async def choose():
            root = (await self.tab.call('DOM.getDocument'))['root']
            node = await self.tab.call('DOM.querySelector', nodeId=root['nodeId'], selector='input[type=file]')
            await self.tab.call('DOM.setFileInputFiles', nodeId=node['nodeId'], files=[str(self.folder / name)])

        await self.settled(f'has({json.dumps(message)}) && !q("input[type=file]").value && ({expected})', choose())

    async def submit(self, title, value, expected):
        await self.key('Enter', expected, setup=f'fill({json.dumps(title)}, {json.dumps(value)})')

    async def booking(self):
        original = '''at(4,4) && has("r4 · confirmed") && detail("Public projection").view.seatId === "A1"
          && cause().recorded.receipt.messageId === "M8" && !q("form")'''
        await self.select('booking/b42', original)
        await self.click('Verify from genesis', 'has("verified from genesis through p4 · 5 entries recomputed")')
        reserve = 'at(1,1) && pending().src === "inventory.reserve@1" && pending().request.seatId === "A1"'
        await self.click('p1 ', reserve)
        await self.click('p2 ', 'at(2,2) && cause().recorded.receipt.reservationId === "R7"')
        await self.click('p3 ', 'at(3,3) && pending().src === "mail.confirm@1" && pending().request.reservationId === "R7"')
        await self.click('p4 ', original)
        await self.click('p1 ', reserve)
        await self.click('Verify from r1', 'has("verified from r1 at p1 through p4 · 3 entries recomputed")')
        await self.click('p0 ', 'at(0,0) && !!button("Fork r0")')
        await self.click('Fork r0', 'focused("sandbox-controls-title") && !!button("Send RESERVE")')
        await self.submit('Send RESERVE', 'A2', 'at(1,1) && pending().request.seatId === "A2"')
        await self.submit('Simulate success', 'fake-R', 'at(2,2) && cause().recorded.receipt.reservationId === "fake-R"')
        await self.click('Send CONFIRM', 'at(3,3) && pending().request.reservationId === "fake-R"')
        await self.submit('Simulate success', 'fake-M', '''at(4,4) && has("r4 · confirmed")
          && detail("Public projection").view.seatId === "A2" && cause().recorded.receipt.messageId === "fake-M"''')
        await self.select('booking/b42', original)

    async def order(self):
        shipped = 'at(2,2) && has("r2 · shipped") && !q("form")'
        await self.select('order/o1', shipped)
        await self.click('p1 ', 'at(1,1) && has("r1 · open.readyToShip")')
        await self.click('Fork r1', 'focused("sandbox-controls-title") && !!button("Send CANCEL")')
        await self.click('Send CANCEL', 'at(2,2) && has("r2 · cancelled") && cause().recorded.event.type === "CANCEL"')
        await self.select('order/o1', shipped)

    async def proof(self):
        approved = 'at(3,2) && cause().recorded.event.approved === true && pending().actor === 2'
        await self.select('proof/p1', approved)
        await self.click('p0 ', 'at(0,0) && pending().actor === 1')
        await self.click('p1 ', '''at(1,1) && detail("Private snapshot").time === 5
          && pending().actor === 2 && pending().src === "layout.render@1"''')
        await self.click('p2 ', 'at(2,1,"denied") && has("guard failed") && !button("Fork")')
        await self.click('p3 ', approved)
        fork = 'focused("sandbox-controls-title") && pending().actor === 2 && !!button("Simulate success")'
        await self.click('Fork r2', fork)
        await self.submit('Simulate success', 'fake-proof', '''at(4,3) && has("r3 · ready")
          && cause().recorded.actor === 2 && cause().recorded.recorded.receipt.proofId === "fake-proof"''')
        await self.select('proof/p1', approved)
        await self.click('Fork r2', fork)
        await self.submit('Advance clock', '10', '''at(4,3) && detail("Private snapshot").time === 10
          && pending().actor === 3 && pending().src === "layout.render@1"
          && has("preparing.layout.rendering · active") && has("preparing.editorial.waiting · active")''')
        await self.select('proof/p1', approved)

    async def count(self, minimum, total, *, deny_first=False):
        await self.click('p0 ', '!!button("Fork r0") && q(".history [aria-current]") === document.activeElement')
        await self.click('Verify from r0', 'has("verified from r0 at p0 through p1 · 1 entries recomputed")')
        await self.click('Fork r0', '''focused("sandbox-controls-title") && !!button("Send COUNT")
          && picker().value.startsWith("sandbox/") && q(".history").children.length === 1
          && has("r0 · ready") && q('[name="COUNT.minimum"]').inputMode === "numeric"''')
        focus = """q('[name="COUNT.minimum"]').focus()"""
        if deny_first:
            await self.key('Enter', '''at(1,0,"denied") && cause().recorded.event.minimum === 9
              && detail("Public projection").view.total === 0 && has("r0 · ready")
              && !button("Fork") && !!button("Send COUNT")''', setup=focus, text='9')
            await self.click('Verify from r0', 'has("verified from r0 at p0 through p1 · 1 entries recomputed")')
        position = 2 if deny_first else 1
        await self.key('Enter', f'medals({minimum},{total},{position}) && q(".history [aria-current]") === document.activeElement',
                       setup=focus, text=str(minimum))
        await self.click('Verify from genesis',
                         f'has("verified from genesis through p{position} · {position + 1} entries recomputed")')
        await self.click('Verify from r1',
                         f'has("verified from r1 at p{position} through p{position} · 0 entries recomputed")')

    async def cedar(self):
        # The ASCII/integer fixture has the same canonical encoding in Python and Reprise.
        source = {'machine': browser.client.parse(Path('examples/medals.machine.json').read_text()),
                  'profile': 'reprise-core/1', 'bindings': {'format': 'bindings/1', 'workers': {}}}
        fingerprint = hashlib.sha256(json.dumps(source, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        source_check = f'medals(2,16) && !q("form") && detail("Pinned definition").fingerprint === "sha256:{fingerprint}"'
        started = time.monotonic()
        await self.select('medals/m1', source_check)
        print(f'First interactive Cedar selection: {time.monotonic() - started:.3f}s')
        started = time.monotonic()
        await self.count(3, 12, deny_first=True)
        print(f'COUNT fork and replay round trip: {time.monotonic() - started:.3f}s')
        # A fresh input not present in either canned history must also be journaled and replay.
        await self.select('medals/m1', source_check)
        await self.count(-1 - secrets.randbelow(1000000), 18)
        await self.select('medals/m1', source_check)
        await self.click('Verify from genesis', 'has("verified from genesis through p1 · 2 entries recomputed")')
        print('PASS Cedar source identity, COUNT, fresh forks, isolation and replay')

    async def witnesses(self):
        await self.select('booking/b42')
        await self.key('Tab', 'q("input[type=file]").matches(":focus-visible")')
        await self.file('edited-order.json', 'Could not verify',
                        '!document.body.textContent.includes("unverified-claim") && has("confirmed")')
        await self.file('large.json', 'no larger than', 'document.activeElement.type === "file" && has("confirmed")')
        await self.file('initial.json', 'first failure at p0/r0',
                        'has("<img src=x") && !q("img") && has("No root transition") && !button("Fork")')
        print('PASS rejected tampering and oversize, text-only initialization failure, no p0 fork')
        await self.file('order.json', 'first failure at p1/r1', '''focused("failure-title")
          && selected("demo/broken-order/witness/0") && has('/machine/states/open/on/DISPATCHED')
          && has('previously accepted PAYMENT_RECEIVED') && !q('form')''')
        await self.key('Tab', 'document.activeElement.matches("summary")')  # companion details
        await self.key('Tab', 'button("Fork before failure").matches(":focus-visible")')
        await self.key('Enter', 'focused("sandbox-controls-title")')
        await self.key('Enter', 'has("r1 · open.readyToShip")', setup='button("Send PAYMENT_RECEIVED").focus()')
        await self.key('Enter', 'has("r2 · shipped") && !q("#failure-title")', setup='button("Send DISPATCHED").focus()')
        await self.select('demo/broken-order/witness/0')
        await self.click('Verify from genesis', 'has("2 entries recomputed") && has("first failure at p1/r1") && !q("form")')
        await self.file('edited-booking.json', 'Could not verify', '''!document.body.textContent.includes("unverified-claim")
          && has("first failure at p1/r1") && document.activeElement.type === "file"''')
        await self.file('booking.json', 'first failure at p2/r2', '''focused("failure-title")
          && selected("demo/broken-booking/witness/0") && has("/machine/states/reserving/invoke/onError") && !q("form")''')
        await self.click('Fork before failure · p1/r1', 'focused("sandbox-controls-title") && !!button("Simulate success")')
        await self.submit('Simulate success', 'fake-R', '''has("r2 · reserved") && has("fake-R") && !!button("Send CONFIRM")
          && cause().recorded.receipt.reservationId === "fake-R"
          && detail("Private snapshot").actors[0].context.reservationId === "fake-R"''')
        await self.select('demo/broken-booking/witness/0', '''has('Simulated error') && !has('fake-R') && !q('form')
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


async def navigate(tab, url):
    # A load event alone does not mean the local kernel has initialized the demo journals.
    async with deadline(NAVIGATION_SECONDS, 'file navigation to interactive Booking r4') as started:
        navigation = await tab.call('Page.navigate', url=url)
        assert not navigation.get('errorText'), 'Inspector file navigation failed'
        ready = '''document.querySelector('main:not([inert]) .history [aria-current]:enabled') !== null &&
          document.querySelector('[name=timeline]:enabled')?.value === 'booking/b42' &&
          document.querySelector('#status')?.textContent.includes('r4 · State: confirmed')'''
        while not await tab.evaluate(ready):
            await asyncio.sleep(.025)
        assert tab.requested and tab.navigated, 'Missing file request or navigation event'
        assert await tab.evaluate('location.href') == url
        assert await tab.evaluate('navigator.onLine === false'), 'Offline emulation is not active'
        elapsed = time.monotonic() - started
    print(f'Fresh file navigation to interactive Booking r4: {elapsed:.3f}s', flush=True)


async def check(tab, folder, lean, url):
    async with deadline(ACTION_SECONDS, 'offline guard setup'):
        await tab.prepare(url)
    await navigate(tab, url)
    async with deadline(ACTION_SECONDS, 'inspector setup'):
        if lean:
            assert await tab.evaluate('''!!document.querySelector('option[value="medals/m1"]') &&
              ![...document.scripts].some(s => s.src.endsWith('/inspector.js'))'''), 'Expected Lean, not classic'
        else:
            await tab.evaluate((browser.CLIENT / 'walkthrough.js').read_text())
            print('PASS README Booking, Order and Proof walkthrough')
        await tab.call('Emulation.setDeviceMetricsOverride', width=360, height=780, mobile=True, deviceScaleFactor=1)
        await tab.call('Emulation.setEmulatedMedia', features=[{'name': 'prefers-reduced-motion', 'value': 'reduce'}])
        controls = Path('scripts/inspector-controls.js').read_text()
        await tab.evaluate('''const { q, has, button, picker, choose, layout, focused, selected, cause, detail,
          at, pending, fill, medals } = ''' + controls)
    ui = Walkthrough(tab, folder)
    if lean:
        await ui.cedar()
        await ui.booking()
        await ui.order()
        await ui.proof()
        print('PASS README Booking, Order and Proof walkthrough')
    await ui.witnesses()
    async with deadline(ACTION_SECONDS, 'final offline checks'):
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
