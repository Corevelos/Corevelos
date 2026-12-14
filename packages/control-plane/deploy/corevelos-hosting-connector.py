#!/usr/bin/env python3
"""Publish a sandbox port or open a local forward to a private Corevelos service."""

import argparse
import asyncio
import http.client
import json
import random
import re
import socket
import ssl
import struct
import sys
from pathlib import Path
from urllib.parse import urlsplit

from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus, WebSocketException

FRAME = 65536
MUX_HEADER_STRUCT = struct.Struct(">BII")
MUX_FRAME_SYN = 1
MUX_FRAME_DATA = 2
MUX_FRAME_FIN = 3
MUX_FRAME_RST = 4
MUX_FRAME_WIN = 5
MUX_FRAME_PING = 6
MUX_FRAME_PONG = 7
MUX_MAX_CHUNK = FRAME - 16
MUX_WS_MAX_PAYLOAD = FRAME + 1024
MUX_INITIAL_WINDOW = 256 * 1024
MUX_ACK_THRESHOLD = 128 * 1024
MAX_TASKS = 256
MAX_MUX_STREAMS = 2048
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}\Z")
SSL_CONTEXT = ssl.create_default_context()


def session(url, token=None, max_queue=4):
    kwargs = {"ssl": SSL_CONTEXT} if url.startswith("wss://") else {}
    return connect(
        url,
        additional_headers={"Authorization": f"Bearer {token}"} if token else None,
        compression=None,
        max_size=MUX_WS_MAX_PAYLOAD,
        max_queue=max_queue,
        open_timeout=10,
        close_timeout=2,
        proxy=None,
        **kwargs,
    )


async def relay(websocket, reader, writer):
    async def upload():
        while data := await reader.read(FRAME):
            await websocket.send(data)
        await websocket.send("end")

    async def download():
        async for data in websocket:
            if data == "end":
                if writer.can_write_eof():
                    writer.write_eof()
                return
            if not isinstance(data, bytes):
                raise ValueError("Invalid tunnel frame")
            writer.write(data)
            await writer.drain()
        raise ConnectionError("Tunnel closed")

    tasks = [asyncio.create_task(upload()), asyncio.create_task(download())]
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def is_ready_status(status, path):
    return 200 <= status < (400 if path == "/" else 300)


def http_ready(port, path):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", path, headers={"Connection": "close"})
        if not is_ready_status(connection.getresponse().status, path):
            raise ConnectionError("Application is not ready")
    finally:
        connection.close()


async def monitor_readiness(control, port, path):
    failures = 0
    while True:
        await asyncio.sleep(10)
        try:
            await asyncio.to_thread(http_ready, port, path)
            failures = 0
        except (OSError, http.client.HTTPException):
            failures += 1
            if failures == 3:
                await control.close(code=1013, reason="Application is not ready")
                return


class _MuxStreamState:
    def __init__(self, stream_id):
        self.stream_id = stream_id
        self.incoming = asyncio.Queue(maxsize=1024)
        self.send_window = MUX_INITIAL_WINDOW
        self.receive_window = MUX_INITIAL_WINDOW
        self.receive_ended = False
        self.window_event = asyncio.Event()
        self.closed_event = asyncio.Event()

    def abort(self):
        self.closed_event.set()
        self.window_event.set()
        # Discard buffered upload data on reset and wake a stalled consumer.
        while not self.incoming.empty():
            self.incoming.get_nowait()
        self.incoming.put_nowait((MUX_FRAME_RST, b""))


def resolve_publish_host(mode):
    if mode != "interface":
        return "127.0.0.1"
    # Native guest proxies that inspect X-Forwarded-For reject 127.0.0.1 loopback hops
    # when forwarding locally inside the same VM; dialing the VM interface IP matches
    # the isolated container bridge peer address without altering the upstream image.
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("1.1.1.1", 80))
        address = sock.getsockname()[0]
        return address if address and not address.startswith("127.") else "127.0.0.1"
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


async def publish_mux(control, port, readiness_path=None, target_host="127.0.0.1"):
    send_lock = asyncio.Lock()
    streams = {}
    tasks = set()

    async def send_frame(frame_type, stream_id, arg, payload=b""):
        packet = MUX_HEADER_STRUCT.pack(frame_type, stream_id, arg) + payload
        async with send_lock:
            await control.send(packet)

    async def handle_stream(state):
        writer = None
        closed_by_remote = False
        try:
            try:
                reader, writer = await asyncio.wait_for(asyncio.open_connection(target_host, port), timeout=3)
            except (OSError, TimeoutError):
                await send_frame(MUX_FRAME_RST, state.stream_id, 1)
                return

            async def pump_in():
                nonlocal closed_by_remote
                unacked = 0
                while True:
                    ftype, payload = await state.incoming.get()
                    if ftype == MUX_FRAME_DATA:
                        writer.write(payload)
                        await writer.drain()
                        unacked += len(payload)
                        if unacked >= MUX_ACK_THRESHOLD and not state.closed_event.is_set():
                            state.receive_window += unacked
                            await send_frame(MUX_FRAME_WIN, state.stream_id, unacked)
                            unacked = 0
                    elif ftype == MUX_FRAME_FIN:
                        if writer.can_write_eof():
                            writer.write_eof()
                        return
                    elif ftype == MUX_FRAME_RST:
                        closed_by_remote = True
                        return

            async def pump_out():
                while not state.closed_event.is_set():
                    data = await reader.read(MUX_MAX_CHUNK)
                    if not data:
                        if not state.closed_event.is_set():
                            await send_frame(MUX_FRAME_FIN, state.stream_id, 0)
                        return
                    offset = 0
                    total = len(data)
                    while offset < total and not state.closed_event.is_set():
                        while state.send_window <= 0 and not state.closed_event.is_set():
                            state.window_event.clear()
                            await state.window_event.wait()
                        if state.closed_event.is_set():
                            return
                        chunk_len = min(total - offset, MUX_MAX_CHUNK, state.send_window)
                        state.send_window -= chunk_len
                        await send_frame(MUX_FRAME_DATA, state.stream_id, 0, data[offset:offset + chunk_len])
                        offset += chunk_len

            in_task = asyncio.create_task(pump_in())
            out_task = asyncio.create_task(pump_out())
            try:
                done, pending_tasks = await asyncio.wait({in_task, out_task}, return_when=asyncio.FIRST_EXCEPTION)
                for finished in done:
                    if finished.exception() is not None:
                        for remaining in pending_tasks:
                            remaining.cancel()
                        raise finished.exception()
                if pending_tasks:
                    # Wait for the opposite half unless peer sent RST.
                    if closed_by_remote or state.closed_event.is_set():
                        for remaining in pending_tasks:
                            remaining.cancel()
                    await asyncio.gather(*pending_tasks, return_exceptions=True)
            finally:
                for sub in (in_task, out_task):
                    if not sub.done():
                        sub.cancel()
                await asyncio.gather(in_task, out_task, return_exceptions=True)
        except (OSError, TimeoutError, WebSocketException, ValueError, asyncio.CancelledError):
            if not state.closed_event.is_set() and not closed_by_remote:
                try:
                    await send_frame(MUX_FRAME_RST, state.stream_id, 0)
                except (OSError, WebSocketException):
                    pass
        finally:
            state.closed_event.set()
            state.window_event.set()
            streams.pop(state.stream_id, None)
            if writer:
                writer.close()

    monitor = asyncio.create_task(monitor_readiness(control, port, readiness_path)) if readiness_path else None
    try:
        async for frame in control:
            if not isinstance(frame, bytes) or len(frame) < MUX_HEADER_STRUCT.size:
                raise ValueError("Invalid mux frame")
            ftype, stream_id, arg = MUX_HEADER_STRUCT.unpack_from(frame, 0)
            payload = frame[MUX_HEADER_STRUCT.size:]
            if ftype < MUX_FRAME_SYN or ftype > MUX_FRAME_PONG:
                raise ValueError("Unknown mux frame")
            if ftype in (MUX_FRAME_PING, MUX_FRAME_PONG):
                if stream_id != 0 or payload:
                    raise ValueError("Invalid mux control frame")
            elif stream_id == 0 or stream_id % 2 != 1:
                raise ValueError("Invalid mux stream identity")
            if ftype == MUX_FRAME_DATA:
                if arg != 0 or not payload or len(payload) > MUX_MAX_CHUNK:
                    raise ValueError("Invalid mux data frame")
            elif payload:
                raise ValueError("Invalid mux control payload")
            if ftype == MUX_FRAME_SYN and arg != MUX_INITIAL_WINDOW:
                raise ValueError("Invalid mux initial window")
            if ftype == MUX_FRAME_FIN and arg != 0:
                raise ValueError("Invalid mux end frame")
            if ftype == MUX_FRAME_WIN and not 0 < arg <= MUX_INITIAL_WINDOW:
                raise ValueError("Invalid mux window update")
            if ftype == MUX_FRAME_PING:
                await send_frame(MUX_FRAME_PONG, 0, arg)
                continue
            if ftype == MUX_FRAME_PONG:
                continue
            if ftype == MUX_FRAME_SYN:
                if stream_id in streams or len(streams) >= MAX_MUX_STREAMS:
                    await send_frame(MUX_FRAME_RST, stream_id, 0)
                    continue
                state = _MuxStreamState(stream_id)
                streams[stream_id] = state
                task = asyncio.create_task(handle_stream(state))
                tasks.add(task)
                task.add_done_callback(tasks.discard)
                continue
            state = streams.get(stream_id)
            if not state:
                continue
            if ftype == MUX_FRAME_DATA:
                if state.receive_ended or len(payload) > state.receive_window or state.incoming.full():
                    raise ValueError("Mux receive credit exceeded")
                state.receive_window -= len(payload)
                state.incoming.put_nowait((MUX_FRAME_DATA, payload))
            elif ftype == MUX_FRAME_FIN:
                if state.receive_ended:
                    continue
                state.receive_ended = True
                if state.incoming.full():
                    raise ValueError("Mux receive queue exceeded")
                state.incoming.put_nowait((MUX_FRAME_FIN, b""))
            elif ftype == MUX_FRAME_RST:
                state.abort()
            elif ftype == MUX_FRAME_WIN:
                if arg > MUX_INITIAL_WINDOW - state.send_window:
                    raise ValueError("Mux send credit exceeded")
                state.send_window += arg
                state.window_event.set()
    finally:
        if monitor:
            monitor.cancel()
            await asyncio.gather(monitor, return_exceptions=True)
        for state in list(streams.values()):
            state.abort()
        for task in list(tasks):
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def publish(gateway, token, port, ready_file=None, readiness_path=None, target_host="127.0.0.1"):
    async def forward(connection_id):
        writer = None
        try:
            async with session(f"{gateway}/v1/data", connection_id) as socket:
                reader, writer = await asyncio.wait_for(asyncio.open_connection(target_host, port), timeout=3)
                await relay(socket, reader, writer)
        except (OSError, TimeoutError, WebSocketException, ValueError):
            pass
        finally:
            if writer:
                writer.close()

    delay = 1
    publisher_path = "/v3/publish"
    while True:
        tasks = set()
        try:
            if readiness_path:
                await asyncio.to_thread(http_ready, port, readiness_path)
            else:
                _, listener = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), timeout=3)
                listener.close()
                await asyncio.wait_for(listener.wait_closed(), timeout=2)
            if ready_file:
                ready_file.with_name("local-ready").touch()
            queue_limit = 64 if publisher_path == "/v3/publish" else 4
            async with session(f"{gateway}{publisher_path}", token, max_queue=queue_limit) as control:
                if publisher_path in ("/v2/publish", "/v3/publish"):
                    acknowledgement = await asyncio.wait_for(control.recv(), timeout=10)
                    if acknowledgement != "ready":
                        raise ValueError("Invalid publisher acknowledgement")
                delay = 1
                if ready_file:
                    ready_file.touch()
                if publisher_path == "/v3/publish":
                    await publish_mux(control, port, readiness_path, target_host)
                else:
                    monitor = asyncio.create_task(monitor_readiness(control, port, readiness_path)) if readiness_path else None
                    try:
                        async for connection_id in control:
                            if isinstance(connection_id, str) and TOKEN.fullmatch(connection_id) and len(tasks) < MAX_TASKS:
                                task = asyncio.create_task(forward(connection_id))
                                tasks.add(task)
                                task.add_done_callback(tasks.discard)
                    finally:
                        if monitor:
                            monitor.cancel()
                            await asyncio.gather(monitor, return_exceptions=True)
        except (OSError, TimeoutError, WebSocketException, ValueError, http.client.HTTPException) as error:
            if isinstance(error, InvalidStatus) and error.response.status_code == 404:
                if publisher_path == "/v3/publish":
                    publisher_path = "/v2/publish"
                    continue
                if publisher_path == "/v2/publish":
                    publisher_path = "/v1/publish"
                    continue
                raise SystemExit("This publisher credential has been replaced or revoked.") from None
        finally:
            if ready_file:
                ready_file.unlink(missing_ok=True)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.sleep(delay + random.random())
        delay = min(30, delay * 2)


async def private_client(gateway, token, port, _ready_file=None):
    limit = asyncio.Semaphore(32)

    async def forward(reader, writer):
        try:
            if limit.locked():
                return
            async with limit:
                async with session(f"{gateway}/v1/connect", token) as socket:
                    await relay(socket, reader, writer)
        except (OSError, TimeoutError, WebSocketException, ValueError):
            pass
        finally:
            writer.close()

    server = await asyncio.start_server(forward, "127.0.0.1", port)
    async with server:
        await server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["publish", "connect"])
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--local-port", type=int, help="Local listening port for a private client")
    parser.add_argument("--ready-file", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--upstream-host", choices=["loopback", "interface"], default="loopback", help=argparse.SUPPRESS)
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text())
        gateway, token = config["gateway"], config["token"]
        url = urlsplit(gateway)
        if url.scheme != "wss" or not url.hostname or url.username or url.password or url.path or url.query or url.fragment:
            raise ValueError()
        port = args.local_port if args.mode == "connect" and args.local_port is not None else config["port"]
        readiness_path = config.get("readinessPath")
        if readiness_path is not None and (not isinstance(readiness_path, str) or not re.fullmatch(r"/(?!/)[!-~]{0,511}", readiness_path) or "\\" in readiness_path or "#" in readiness_path):
            raise ValueError()
        if not TOKEN.fullmatch(token) or type(port) is not int or not 1 <= port <= 65535:
            raise ValueError()
    except (OSError, KeyError, TypeError, ValueError):
        parser.error("Invalid connector configuration.")
    try:
        if args.mode == "publish":
            target_host = resolve_publish_host(args.upstream_host)
            asyncio.run(publish(gateway, token, port, args.ready_file, readiness_path, target_host))
        else:
            asyncio.run(private_client(gateway, token, port))
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
