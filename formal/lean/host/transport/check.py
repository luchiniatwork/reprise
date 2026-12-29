"""Loopback test drivers only. Test markers below are not protocol fixtures."""

import asyncio
import json
import socket
import ssl
import sys
from contextlib import AsyncExitStack, suppress
from pathlib import Path

from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

HOST = "127.0.0.1"
TOKEN = "Bearer probe-only"
ORIGIN = "https://inspector.example:9443"
PROTOCOL = "reprise.v1.view1"
SCRATCH = Path(sys.argv[1])


def feed(port, *, token=TOKEN, origin=None, protocols=(PROTOCOL,), tls=None, extra=()):
    headers = [] if token is None else [("Authorization", token)]
    return connect(
        f"{'wss' if tls else 'ws'}://{HOST}:{port}/v1/feed",
        additional_headers=[*headers, *extra], origin=origin, subprotocols=protocols,
        ssl=tls, proxy=None, open_timeout=3, close_timeout=2, ping_interval=None,
    )


async def raw(port, request, tls=None):
    reader, writer = await asyncio.open_connection(HOST, port, ssl=tls)
    try:
        writer.write(request)
        await writer.drain()
        return await reader.read()
    except ConnectionResetError:
        return b""
    finally:
        writer.close()
        with suppress(ConnectionError):
            await writer.wait_closed()


async def post(port, status=200, *, body=b"{}", token=TOKEN, origin=None,
               path="/v1/actors", media="application/json", extra="", tls=None):
    auth = f"Authorization: {token}\r\n" if token is not None else ""
    origin = f"Origin: {origin}\r\n" if origin is not None else ""
    request = (f"POST {path} HTTP/1.1\r\nHost: {HOST}:{port}\r\n{auth}{origin}{extra}"
               f"Content-Type: {media}\r\nContent-Length: {len(body)}\r\n\r\n").encode()
    result = await raw(port, request + body, tls)
    headers, payload = result.split(b"\r\n\r\n", 1)
    assert int(headers.split()[1]) == status, headers
    assert b"Cache-Control: no-store" in headers
    if status == 401:
        assert b"WWW-Authenticate: Bearer" in headers
    if status == 200:
        assert payload == f'{{"bytes":{len(body)}}}'.encode()
    else:
        code = {400: "invalid", 401: "unauthenticated", 403: "forbidden",
                413: "tooLarge", 415: "unsupportedMedia", 503: "unknownCommit"}[status]
        assert payload == f'{{"v":1,"op":"error","code":"{code}"}}'.encode()


async def denied(port, status, **kwargs):
    try:
        async with feed(port, **kwargs):
            raise AssertionError("unexpected upgrade")
    except InvalidStatus as err:
        response = err.response
        assert response.status_code == status
        assert response.headers["Cache-Control"] == "no-store"
        if status == 401:
            assert response.headers["WWW-Authenticate"] == "Bearer"
        code = {400: "upgradeRequired", 401: "unauthenticated", 403: "forbidden"}[status]
        assert json.loads(response.body) == {"v": 1, "op": "error", "code": code}


async def admission(port):
    for token in [None, "Bearer incorrect", "Basic probe-only"]:
        await post(port, 401, token=token)
        await denied(port, 401, token=token)
    await post(port, 401, extra=f"Authorization: {TOKEN}\r\n")
    await denied(port, 401, extra=[("Authorization", TOKEN)])
    for origin in ["null", "", "https://inspector.example", "http://inspector.example:9443",
                   ORIGIN + "/", ORIGIN + " " + ORIGIN]:
        await post(port, 403, origin=origin)
        await denied(port, 403, origin=origin)
    await post(port, 403, origin=ORIGIN, extra=f"Origin: {ORIGIN}\r\n")
    await denied(port, 403, origin=ORIGIN, extra=[("Origin", ORIGIN)])
    for protocols in [None, [PROTOCOL.upper()], ["other"]]:
        await denied(port, 400, protocols=protocols)
    await post(port, origin=ORIGIN, media="Application/JSON; charset=UTF-8")
    await post(port, 400, path="/v1/actors?q=1")
    await post(port, 415, media="text/plain")
    await post(port, 415, extra="Content-Encoding: gzip\r\n")
    print("PASS bearer + exact Origin, routes, media, upgrade subprotocol")


async def framing(port):
    base = (f"POST /v1/actors HTTP/1.1\r\nHost: {HOST}\r\nAuthorization: {TOKEN}\r\n"
            "Content-Type: application/json\r\n").encode()
    for fields in [b"Content-Length: 2\r\nContent-Length: 2", b"Content-Length: 2, 2",
                   b"Transfer-Encoding: chunked\r\nContent-Length: 2", b"Transfer-Encoding: chunked",
                   b"Origin: https://inspector.example:9443\r\n folded\r\nContent-Length: 2"]:
        response = await raw(port, base + fields + b"\r\n\r\n{}")
        assert not response or response.startswith(b"HTTP/1.1 400 ")
    prefix = base + b"Content-Length: 2\r\nX-Pad: "
    request = prefix.ljust(16384 - 4, b"x") + b"\r\n\r\n{}"
    assert (await raw(port, request)).startswith(b"HTTP/1.1 200 ")
    assert not await raw(port, request.replace(b"X-Pad: ", b"X-Pad: x"))
    await post(port, body=b"x" * 16384)
    await post(port, 413, body=b"x" * 16385)
    await post(port, 503, body=b"oversize")
    # Public lane receives bytes, even if not valid UTF-8 or JSON.
    await post(port, body=b"\x00\xff")
    print("PASS 16 KiB headers/body, HTTP framing, raw bytes and output cap")


async def exchange(ws, value="hello"):
    await ws.send(value)
    assert await ws.recv() == str(len(value.encode()))


async def expect_close(ws, code):
    await asyncio.wait_for(ws.wait_closed(), 3)
    assert ws.close_code == code, (ws.close_code, code)


async def messages(port):
    async with feed(port, protocols=["other", PROTOCOL], origin=ORIGIN) as a, feed(port) as b:
        for ws in (a, b):
            assert ws.subprotocol == PROTOCOL
            assert ws.response is not None
            assert "Sec-WebSocket-Extensions" not in ws.response.headers
        await asyncio.gather(exchange(a, "hello\x00🌎"), exchange(b), post(port))
        await a.send(["x" * 8192, "é" * 4096])
        assert await a.recv() == "16384"
        await b.send("large")
        assert await b.recv() == "x" * 131072
        # No final fragment yet: the server must reject immediately. Iterable
        # send() appends an extra empty frame that can race the server's close.
        async with a.send_context():
            a.protocol.send_text(b"x" * 8192, fin=False)
            a.protocol.send_continuation(b"x" * 8193, fin=False)
        await expect_close(a, 1009)
        await exchange(b)
    async with feed(port) as ws:
        async with ws.send_context():
            ws.protocol.send_text(b"x" * 8192, fin=False)
            ws.protocol.send_continuation(b"x" * 8193, fin=True)
        await expect_close(ws, 1009)
    for data, text, code in [("x" * 16385, True, 1009), (b"binary", False, 1003),
                             (b"\xff", True, 1007), ("oversize", True, 1011),
                             ("burst", True, 1013), ("expire", True, 1008)]:
        async with feed(port) as ws:
            await ws.send(data, text=text)
            await expect_close(ws, code)
    print("PASS two clients + HTTP, fragmented input limit, close codes and expiry")


async def stalled(port, process):
    async with feed(port) as healthy, feed(port) as slow:
        slow.transport.get_extra_info("socket").setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        slow.transport.pause_reading()
        # Produce faster than a non-reader can drain. Allow one full poll cycle
        # per item; this is not a single burst before the first write.
        marker = asyncio.create_task(process.stdout.readline())
        for _ in range(80):
            await slow.send("large")
            await asyncio.sleep(0.025)
            if marker.done():
                break
        assert await asyncio.wait_for(marker, 1) == b"queue full\n"
        await asyncio.wait_for(asyncio.gather(exchange(healthy), post(port)), 0.8)
        slow.transport.abort()
        async with feed(port) as no_pong:
            no_pong.transport.pause_reading()
            await asyncio.sleep(1.2)  # two accelerated heartbeat intervals
            no_pong.transport.resume_reading()
            await expect_close(no_pong, 1013)
        await exchange(healthy)
        async with feed(port) as reconnected:
            await exchange(reconnected)
    print("PASS stalled receiver queue bound, independent progress, ping timeout, reconnect")


async def capacity(port):
    async with AsyncExitStack() as stack:
        for _ in range(8):
            await stack.enter_async_context(feed(port))
        assert not await raw(port, b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
    await post(port)
    reader, writer = await asyncio.open_connection(HOST, port)
    writer.write(b"POST /v1/actors HTTP/1.1\r\n")
    assert await asyncio.wait_for(reader.read(), 6) == b""
    writer.close()
    print("PASS connection slots, slot reuse, incomplete request deadline")


async def pipe(reader, writer):
    try:
        while chunk := await reader.read(16384):
            writer.write(chunk)
            await writer.drain()
    finally:
        writer.close()


async def tls_boundary(port):
    # Trusted test terminator: byte copy only, no HTTP/WS parsing or auth.
    async def relay(reader, writer):
        upstream, target = await asyncio.open_connection(HOST, port)
        await asyncio.gather(pipe(reader, target), pipe(upstream, writer))

    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(SCRATCH / "cert.pem", SCRATCH / "key.pem")
    client = ssl.create_default_context(cafile=SCRATCH / "cert.pem")
    async with await asyncio.start_server(relay, HOST, 0, ssl=server) as listener:
        secure = listener.sockets[0].getsockname()[1]
        try:
            await asyncio.open_connection(HOST, secure, ssl=ssl.create_default_context())
            raise AssertionError("untrusted certificate accepted")
        except ssl.SSLCertVerificationError:
            pass
        await post(secure, tls=client, origin=ORIGIN)
        await denied(secure, 401, tls=client, token=None)
        async with feed(secure, tls=client) as ws:
            await exchange(ws)
    print("PASS trusted local TLS endpoint HTTPS/WSS and untrusted certificate refusal")


async def main():
    if not __debug__:
        raise RuntimeError("assertions required")
    process = await asyncio.create_subprocess_exec(SCRATCH / "probe", stdout=asyncio.subprocess.PIPE)
    try:
        assert process.stdout is not None
        line = await process.stdout.readline()
        assert line.startswith(b"listening "), line
        port = int(line.split()[1])
        await admission(port)
        await framing(port)
        await messages(port)
        await stalled(port, process)
        await capacity(port)
        await tls_boundary(port)
        async with feed(port) as a, feed(port) as b, feed(port) as stalled_peer:
            stalled_peer.transport.pause_reading()  # never complete the close handshake
            _, partial = await asyncio.open_connection(HOST, port)
            partial.write(b"POST /v1")
            await partial.drain()
            process.terminate()
            await asyncio.gather(expect_close(a, 1001), expect_close(b, 1001))
            assert await asyncio.wait_for(process.wait(), 3) == 0
            assert await process.stdout.read() == b"stopped\n"
            partial.close()
            stalled_peer.transport.abort()
        print("PASS SIGTERM 1001 + Lean session cleanup and clean exit")
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(asyncio.wait_for(main(), 35))
