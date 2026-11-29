"""Loopback fixtures shared by the fault-gateway self-tests.

Everything here runs on 127.0.0.1 with ephemeral ports so the suite needs no
network access and can run in CI or inside a network namespace.
"""

from __future__ import annotations

import asyncio
import contextlib
import shutil
import ssl
import subprocess
import time
import unittest
from pathlib import Path

PAYLOAD = bytes(range(256)) * 1024        # 256 KiB, used for stall/corruption tests
MEDIUM_PAYLOAD = bytes(range(256)) * 512  # 128 KiB, used for rate-limit tests
SMALL_PAYLOAD = bytes(range(256)) * 64    # 16 KiB, used for latency/profile tests
FLAKY_PAYLOAD = bytes(range(256)) * 128   # 32 KiB, used for the L2 flaky profile
CHAOS_PAYLOAD = bytes(range(256)) * 256   # 64 KiB, used for the L3 chaos profile


async def _cancel(task: asyncio.Task) -> None:
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task


async def _discard(reader: asyncio.StreamReader) -> None:
    try:
        while await reader.read(65536):
            pass
    except (ConnectionError, OSError):
        pass


async def download_handler(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    payload: bytes = PAYLOAD,
    grace: float = 0.2,
) -> None:
    """Push payload downstream, half-close, then linger so the proxy can flush."""
    drain = asyncio.create_task(_discard(reader))
    try:
        writer.write(payload)
        await writer.drain()
        writer.write_eof()
        await asyncio.sleep(grace)
    except (ConnectionError, OSError):
        pass
    finally:
        await _cancel(drain)
        with contextlib.suppress(Exception):
            writer.close()


async def echo_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """Echo until EOF, then half-close."""
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (ConnectionError, OSError):
        pass
    finally:
        with contextlib.suppress(Exception):
            if writer.can_write_eof():
                writer.write_eof()
            writer.close()


class AsyncGatewayTest(unittest.IsolatedAsyncioTestCase):
    """Base case that turns asyncio debug mode off before each test.

    unittest isolates every async test on a Runner(debug=True) loop. Debug mode
    instruments each coroutine step and measurably inflates loopback latency, so
    the timing assertions in this suite would be meaningless without this reset.
    """

    async def asyncSetUp(self) -> None:
        asyncio.get_running_loop().set_debug(False)


class LoopbackServer:
    """Async context manager owning one loopback server and its handler tasks."""

    def __init__(self, handler, ssl_context: ssl.SSLContext | None = None) -> None:
        self._handler = handler
        self._ssl = ssl_context
        self._server: asyncio.AbstractServer | None = None
        self._tasks: set[asyncio.Task] = set()
        self.port = 0

    async def __aenter__(self) -> "LoopbackServer":
        self._server = await asyncio.start_server(
            self._accept, "127.0.0.1", 0, ssl=self._ssl)
        self.port = self._server.sockets[0].getsockname()[1]
        return self

    async def _accept(self, reader: asyncio.StreamReader,
                      writer: asyncio.StreamWriter) -> None:
        task = asyncio.create_task(self._handler(reader, writer))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def __aexit__(self, *exc_info) -> bool:
        assert self._server is not None
        self._server.close()
        for task in list(self._tasks):
            await _cancel(task)
        with contextlib.suppress(Exception):
            await asyncio.wait_for(self._server.wait_closed(), 2.0)
        return False


def download_server(payload: bytes = PAYLOAD, grace: float = 0.2) -> LoopbackServer:
    return LoopbackServer(lambda reader, writer: download_handler(reader, writer, payload, grace))


def echo_server(ssl_context: ssl.SSLContext | None = None) -> LoopbackServer:
    if ssl_context is None:
        return LoopbackServer(echo_handler)
    return LoopbackServer(echo_handler, ssl_context)


async def read_to_eof(
    reader: asyncio.StreamReader,
    timeout: float = 20.0,
) -> tuple[bytes, list[float]]:
    """Read until EOF and return the payload plus inter-chunk arrival gaps."""
    chunks: list[bytes] = []
    gaps: list[float] = []
    last = time.monotonic()
    while True:
        chunk = await asyncio.wait_for(reader.read(65536), timeout)
        now = time.monotonic()
        if not chunk:
            return b"".join(chunks), gaps
        chunks.append(chunk)
        gaps.append(now - last)
        last = now


async def fetch(
    port: int,
    payload: bytes = b"",
    timeout: float = 20.0,
    half_close: bool = True,
) -> tuple[bytes, float, list[float]]:
    """Run one request/response exchange through a listening port."""
    started = time.monotonic()
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    try:
        if payload:
            writer.write(payload)
            await writer.drain()
        if half_close:
            writer.write_eof()
        data, gaps = await read_to_eof(reader, timeout)
    finally:
        writer.close()
        with contextlib.suppress(Exception):
            await writer.wait_closed()
    return data, time.monotonic() - started, gaps


async def fetch_tls(
    port: int,
    payload: bytes,
    context: ssl.SSLContext,
    hostname: str = "localhost",
    timeout: float = 15.0,
) -> bytes:
    reader, writer = await asyncio.open_connection(
        "127.0.0.1", port, ssl=context, server_hostname=hostname)
    try:
        writer.write(payload)
        await writer.drain()
        data = await asyncio.wait_for(reader.readexactly(len(payload)), timeout)
    finally:
        writer.close()
        with contextlib.suppress(Exception):
            await writer.wait_closed()
    return data


def tls_contexts(directory: Path) -> tuple[ssl.SSLContext, ssl.SSLContext]:
    """Create a self-signed server context and a non-verifying client context."""
    key = directory / "key.pem"
    cert = directory / "cert.pem"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
         "-keyout", str(key), "-out", str(cert), "-days", "1",
         "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
        check=True, capture_output=True)
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(cert, key)
    client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    client.check_hostname = False
    client.verify_mode = ssl.CERT_NONE
    return server, client


def have_openssl() -> bool:
    return shutil.which("openssl") is not None
