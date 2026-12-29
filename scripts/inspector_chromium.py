"""Offline inspector checks only. Inherited debugger pipes, never a server."""
import asyncio
import importlib
import os
import sys
import tempfile
from pathlib import Path

# Reuse framing, evaluation and polling. Never run the host HTTPS/Fetch driver.
sys.dont_write_bytecode = True
CLIENT = Path('formal/lean/host/client').resolve()
sys.path.insert(0, str(CLIENT))
client = importlib.import_module('browser')

OFFLINE = [
    ('Network.enable', {}),
    ('Network.setBlockedURLs', {'urls': ['http:*', 'https:*', 'ws:*', 'wss:*', 'ftp:*']}),
    ('Network.emulateNetworkConditions', {'offline': True, 'latency': 0,
                                          'downloadThroughput': -1, 'uploadThroughput': -1}),
    ('Log.enable', {}),
    ('Runtime.enable', {}),
    ('Target.setAutoAttach', {'autoAttach': True, 'waitForDebuggerOnStart': True, 'flatten': True}),
]


def local(url):
    return url.startswith(('file:///', 'data:', 'blob:file:///', 'blob:null/'))


def observe(method, event):
    # Never echo URLs, log entries, exception text or private page state.
    if method == 'Network.requestWillBeSent':
        assert local(event['request']['url']), 'Nonlocal request attempted'
    elif method in ('Network.webSocketCreated', 'Network.webTransportCreated', 'Network.directTCPSocketCreated',
                    'Network.directUDPSocketCreated', 'Page.windowOpen', 'Fetch.requestPaused'):
        raise AssertionError('Unexpected connection or new window: ' + method)
    elif method == 'Network.loadingFailed':
        raise AssertionError('Blocked or failed resource request')
    elif method == 'Log.entryAdded':
        entry = event['entry']
        assert entry['source'] not in ('security', 'network') or entry['level'] not in ('warning', 'error'), \
            'Browser reported a network/security violation'
    elif method == 'Audits.issueAdded':
        assert event['issue']['code'] != 'ContentSecurityPolicyIssue', 'Content security policy violation'
    elif method in ('Runtime.exceptionThrown', 'Inspector.targetCrashed'):
        raise AssertionError('Page or runtime failed: ' + method)


class Offline(client.Browser):
    def __init__(self, proc):
        super().__init__(proc)
        self.document = None
        self.requested = False
        self.navigated = False
        self.worker_commands = {}

    async def worker(self, event):
        # Do not resume JS until the dedicated worker has the same network policy.
        info = event['targetInfo']
        assert event['waitingForDebugger'] and info['type'] == 'worker', 'Unexpected child target'
        assert not info['url'] or local(info['url']), 'Nonlocal worker attempted'
        parent = self.session
        self.session = event['sessionId']
        for method, args in OFFLINE:
            seq = await self.send(method, **args)
            self.worker_commands[seq] = (self.session, method)
        self.session = parent

    async def call(self, method, **params):
        seq = await self.send(method, **params)
        while True:
            message = client.parse((await self.proc.stdout.readuntil(b'\0'))[:-1])
            reply = message.get('id')
            if reply == seq:
                assert 'error' not in message, 'Chromium rejected ' + method
                return message['result']
            if reply in self.worker_commands:
                session, command = self.worker_commands.pop(reply)
                assert 'error' not in message, 'Worker rejected ' + command
                if command != 'Runtime.runIfWaitingForDebugger' and not any(
                        child == session for child, _ in self.worker_commands.values()):
                    parent = self.session
                    self.session = session
                    resume = 'Runtime.runIfWaitingForDebugger'
                    self.worker_commands[await self.send(resume)] = (session, resume)
                    self.session = parent
            elif self.document:
                event, args = message['method'], message.get('params', {})
                if event == 'Network.requestWillBeSent' and args.get('type') == 'Document':
                    assert args['request']['url'] == self.document, 'Unexpected document request'
                    self.requested = True
                if event == 'Page.frameNavigated':
                    assert args['frame']['url'] == self.document, 'Unexpected frame navigation'
                    self.navigated = True
                if event == 'Target.attachedToTarget':
                    await self.worker(args)
                else:
                    observe(event, args)

    async def attach(self):
        self.session = None
        target = await self.call('Target.createTarget', url='about:blank')
        attached = await self.call('Target.attachToTarget', targetId=target['targetId'], flatten=True)
        self.session = attached['sessionId']
        return target['targetId']

    async def sandbox(self):
        target = await self.attach()
        result = await self.call('Page.navigate', url='chrome://sandbox/')
        assert 'errorText' not in result, 'Cannot inspect Linux sandbox status'
        await self.until('document.querySelector("#evaluation")?.innerText === "You are adequately sandboxed."')
        self.session = None
        await self.call('Target.closeTarget', targetId=target)
        print('Chromium Linux sandbox confirmed:', (await self.call('Browser.getVersion'))['product'], flush=True)

    async def prepare(self, url):
        await self.attach()
        await self.until('document.readyState === "complete"')
        await self.call('Page.enable')
        await self.call('Audits.enable')
        for method, args in OFFLINE:
            await self.call(method, **args)
        self.document = url


async def run(chromium, folder, check):
    assert os.geteuid() != 0, 'Run as an ordinary user'
    try:
        assert Path(chromium).is_absolute() and os.access(chromium, os.X_OK), 'Supply an absolute Chromium executable'
        with tempfile.TemporaryFile(dir=folder) as log:
            await launch(chromium, folder, check, log)
    except TimeoutError:
        raise
    except OSError:
        sys.exit('Cannot run Chromium or allocate private diagnostics')


async def launch(chromium, folder, check, log):
    proc = await asyncio.create_subprocess_exec('bash', '-c', 'exec "$@" 3<&0 4>&1 >/dev/null', '_',
        chromium, '--headless', '--remote-debugging-pipe', '--no-first-run', '--disable-extensions',
        '--disable-sync', '--disable-background-networking', '--disable-gpu', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND', '--user-data-dir=' + str(folder / 'profile'), 'about:blank',
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=log, limit=16 * 1024 * 1024)
    tab = Offline(proc)
    try:
        # Also reject a late reply that completes before the loop can dispatch cancellation.
        clock = asyncio.get_running_loop().time
        started = clock()
        await asyncio.wait_for(tab.sandbox(), 20)
        assert clock() - started < 20, 'Timed out: sandbox preflight'
        if check:
            started = clock()
            await asyncio.wait_for(check(tab, folder), 240)
            assert clock() - started < 240, 'Timed out: full page walkthrough'
    except (asyncio.IncompleteReadError, BrokenPipeError, ConnectionResetError):
        log.seek(0)
        errors = log.read(65536)
        if b'SUID sandbox helper' in errors:
            sys.exit('Chromium aborted: SUID sandbox helper is not configured. Use a sandbox-capable runner.')
        if b'No usable sandbox' in errors or b'Failed to move to new namespace' in errors:
            sys.exit('Chromium aborted: no usable sandbox or namespaces. Use a sandbox-capable runner.')
        sys.exit('Chromium closed the debugger pipe. Check browser, sandbox and memory availability.')
    finally:
        assert proc.stdin
        proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except TimeoutError:
            proc.kill()
            await proc.wait()
    assert proc.returncode == 0, 'Chromium did not exit cleanly'
