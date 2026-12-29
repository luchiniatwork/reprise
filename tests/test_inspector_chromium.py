"""Harness and fixture regressions. No Chromium launch or browser-pass claims."""
import asyncio
import contextlib
import importlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path('scripts').resolve()))
check = importlib.import_module('check-inspector')
cdp = check.browser


class Inspector(unittest.TestCase):
    def test_explicit_page(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            root = Path('build/examples')
            root.mkdir(parents=True)
            classic = root / 'inspector.html'
            classic.touch()
            self.assertEqual(check.artifact(False), classic.resolve().as_uri())
            lean = root / 'inspector-lean.html'
            with self.assertRaises(SystemExit):
                check.artifact(True)
            lean.symlink_to(classic.name)
            with self.assertRaises(SystemExit):
                check.artifact(True)
            lean.unlink()
            lean.hardlink_to(classic)
            with self.assertRaises(SystemExit):
                check.artifact(True)
            lean.unlink()
            lean.touch()
            self.assertEqual(check.artifact(True), lean.resolve().as_uri())

    def test_no_extra_flags_or_optimized_assertions(self):
        for args in (['scripts/check-inspector.py', '--preflight', '/missing', '--extra'],
                     ['-O', 'scripts/check-inspector.py', '--preflight', '/missing']):
            result = subprocess.run([sys.executable, '-B', *args], capture_output=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b'assertions required' if '-O' in args else b'unrecognized arguments', result.stderr)

    def test_detect_attempts_even_when_blocked(self):
        options = dict(cdp.OFFLINE)
        self.assertTrue(options['Network.emulateNetworkConditions']['offline'])
        for scheme in ['http', 'https', 'ws', 'wss']:
            self.assertIn(scheme + ':*', options['Network.setBlockedURLs']['urls'])
        for url in ['file:///some/page', 'blob:null/id', 'data:application/wasm;base64,']:
            cdp.observe('Network.requestWillBeSent', {'request': {'url': url}})
        for method, params in [
            ('Network.requestWillBeSent', {'request': {'url': 'https://invalid.test/private'}}),
            ('Network.requestWillBeSent', {'request': {'url': 'http://127.0.0.1/private'}}),
            ('Network.requestWillBeSent', {'request': {'url': 'file://host/private'}}),
            ('Network.webSocketCreated', {}), ('Network.webTransportCreated', {}),
            ('Network.loadingFailed', {'blockedReason': 'inspector'}), ('Fetch.requestPaused', {}),
            ('Audits.issueAdded', {'issue': {'code': 'ContentSecurityPolicyIssue'}}),
            ('Log.entryAdded', {'entry': {'source': 'security', 'level': 'error', 'text': 'private'}}),
            ('Runtime.exceptionThrown', {})
        ]:
            with self.assertRaises(AssertionError) as failure:
                cdp.observe(method, params)
            self.assertNotIn('private', str(failure.exception))

    def test_private_fixtures(self):
        self.assertTrue(os.getenv('VERIFIER_BUILD'), 'Set VERIFIER_BUILD for fixture verification')
        self.addCleanup(os.umask, os.umask(0o077))
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            check.fixtures(folder)
            for item in folder.iterdir():
                self.assertFalse(item.stat().st_mode & 0o077)
            self.assertGreater((folder / 'large.json').stat().st_size, 2 * 1024 * 1024)
            # Validate the disposable fixtures against the existing reader, independently of CDP.
            result = subprocess.run(['bun', '-e', '''
                import { openCounterexample } from './src/verification.ts';
                for (const [name, position] of [['initial',0], ['order',1], ['booking',2]]) {
                  const read = id => Bun.file(process.argv.at(-1) + '/' + id + '.json').json();
                  const witness = await openCounterexample(await read(name));
                  if (witness.rule.firstFailure.position !== position) process.exit(1);
                  if (!position) continue;
                  const edited = await read('edited-' + name);
                  try { await openCounterexample(edited); } catch { continue; }
                  process.exit(1);
                }
            ''', tmp], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            self.assertEqual(result.returncode, 0, 'Fixture verification failed')


class Deadlines(unittest.IsolatedAsyncioTestCase):
    # Advance only the harness clock, never asyncio's scheduling clock.
    url = 'file:///inspector-lean.html'
    requested = navigated = True

    def setUp(self):
        self.now = 0
        self.delay = {}
        self.ui = check.Walkthrough(self, Path('.'))
        self.enterContext(patch.object(check, 'time', self))

    def monotonic(self):
        return self.now

    async def call(self, method, **params):
        if method == 'Input.dispatchKeyEvent':
            method = params['type']
        delay = self.delay.get(method, 0)
        if delay is None:
            self.pending = asyncio.Future()
            await self.pending
        else:
            self.now += delay
        return {'root': {'nodeId': 1}, 'nodeId': 2}

    async def evaluate(self, expression):
        if expression == 'location.href':
            return self.url
        await self.call(expression if expression == 'layout()' or expression.endswith('.click()') else 'poll')
        return True

    async def test_timely_response_includes_layout(self):
        self.delay = {'poll': 27, 'layout()': 2}
        await self.ui.settled('true')
        self.assertEqual(self.now, 29)

    async def test_late_true_navigation(self):
        for delay in [{'poll': 121}, {'Page.navigate': 90, 'poll': 31}]:
            self.delay = delay
            with self.assertRaisesRegex(AssertionError, 'Timed out: file navigation'):
                await check.navigate(self, self.url)

    async def test_late_true_settlement_and_layout(self):
        for delay in [{'poll': 31}, {'poll': 20, 'layout()': 11}]:
            self.delay = delay
            with self.assertRaisesRegex(AssertionError, 'Timed out: true'):
                await self.ui.settled('true')

    async def test_dispatch_shares_transition_budget(self):
        for action, delay in [
            (lambda: self.ui.click('p0', 'true'), {'button("p0").click()': 20, 'poll': 11}),
            (lambda: self.ui.key('Enter', 'true', text='3'), {'Input.insertText': 10, 'keyDown': 10, 'keyUp': 11}),
            (lambda: self.ui.file('test.json', 'test', 'true'), {'DOM.getDocument': 14, 'DOM.setFileInputFiles': 17}),
        ]:
            self.delay = delay
            with self.assertRaisesRegex(AssertionError, 'Timed out:'):
                await action()

    async def test_hanging_cdp_calls_are_cancelled(self):
        self.enterContext(patch.object(check, 'ACTION_SECONDS', .002))
        self.enterContext(patch.object(check, 'NAVIGATION_SECONDS', .002))
        async with asyncio.timeout(.5):  # Guard this test against an absent harness deadline.
            for method, action in [
                ('Page.navigate', lambda: check.navigate(self, self.url)),
                ('poll', lambda: check.navigate(self, self.url)),
                ('keyUp', lambda: self.ui.key('Tab', 'true')),
                ('DOM.querySelector', lambda: self.ui.file('test.json', 'test', 'true')),
                ('poll', lambda: self.ui.select('medals/m1')),
                ('layout()', lambda: self.ui.click('p0', 'true')),
            ]:
                self.delay = {method: None}
                with self.assertRaisesRegex(AssertionError, 'Timed out:'):
                    await action()
                self.assertTrue(self.pending.cancelled())


class Pipe(unittest.IsolatedAsyncioTestCase):
    def stream(self, *events):
        reader = asyncio.StreamReader()
        for packet in events:
            reader.feed_data(json.dumps(packet).encode() + b'\0')
        reader.feed_eof()

        class Packet:
            stdout = reader

        class Trial(cdp.Offline):
            async def send(self, method, **params):
                self.seq += 1
                return self.seq

        tab = Trial(Packet())
        tab.document = 'file:///inspector-lean.html'
        return tab

    async def test_event_before_reply_cannot_be_ignored(self):
        tab = self.stream({'method': 'Network.loadingFailed', 'params': {}}, {'id': 1, 'result': {}})
        with self.assertRaisesRegex(AssertionError, 'Blocked'):
            await tab.call('Page.navigate')

    async def test_navigation_and_worker_guard(self):
        url = 'file:///inspector-lean.html'
        worker = {'method': 'Target.attachedToTarget', 'params': {'sessionId': 'worker', 'waitingForDebugger': True,
                  'targetInfo': {'type': 'worker', 'url': 'blob:null/id'}}}
        tab = self.stream({'method': 'Network.requestWillBeSent', 'params': {'type': 'Document', 'request': {'url': url}}},
                          {'method': 'Page.frameNavigated', 'params': {'frame': {'url': url}}}, worker,
                          *({'id': seq, 'result': {}} for seq in range(2, 3 + len(cdp.OFFLINE))), {'id': 1, 'result': {}})
        await tab.call('Page.navigate')
        self.assertTrue(tab.requested and tab.navigated)
        self.assertFalse(tab.worker_commands)
        self.assertEqual(tab.seq, 2 + len(cdp.OFFLINE))  # navigate, guard, resume
        tab = self.stream(worker, {'id': 2, 'error': {}}, {'id': 1, 'result': {}})
        with self.assertRaisesRegex(AssertionError, 'Worker rejected'):
            await tab.call('Page.navigate')
        self.assertEqual(tab.seq, 1 + len(cdp.OFFLINE))  # no resume


if __name__ == '__main__':
    os.umask(0o077)
    unittest.main()
