#!/usr/bin/env python3
"""A stand-in for a Nostr relay, the part of NIP-01 that lib/livepub.ts and tools/oma.sh listen use, for tests: EVENT
(answered OK, passed on to the subscriptions it matches, kept nowhere, as relays do with ephemeral kinds), REQ and CLOSE.

Run: python3 tests/mock_relay.py: it prints its port once it is listening (as tests/mock_desk.py). MOCK_RELAY_EMIT, if set, is a JSON list of events to make up, each
{"after": <seconds>, "problem": <id>, "what": "note", "sec": <secret key, hex>, "forge": "sig" (a broken signature)}:
each is made (created now, signed with sec) and sent to every new subscription it matches, that many seconds after the
subscription opens: a publisher, without one. python3 tests/mock_relay.py --pubkey <sec> prints sec's public key.
MOCK_RELAY_LOG, if set, gets one JSON line per message received. Signatures are not checked here (Relay(check=...) can)."""
import base64
import hashlib
import json
import os
import socket
import struct
import sys
import threading
import time

GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
KIND = 29470  # lib/livepub.ts LIVE_KIND

# BIP-340 signing, to make up the desk's events (from the BIP's reference implementation, public domain)
P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798, 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)


def _add(a, b):
    if a is None:
        return b
    if b is None:
        return a
    if a[0] == b[0] and a[1] != b[1]:
        return None
    lam = (3 * a[0] * a[0] * pow(2 * a[1], -1, P) if a == b else (b[1] - a[1]) * pow(b[0] - a[0], -1, P)) % P
    x = (lam * lam - a[0] - b[0]) % P
    return x, (lam * (a[0] - x) - a[1]) % P


def _mul(pt, n):
    r = None
    while n:
        if n & 1:
            r = _add(r, pt)
        pt, n = _add(pt, pt), n >> 1
    return r


def _tagged(tag: str, msg: bytes) -> bytes:
    h = hashlib.sha256(tag.encode()).digest()
    return hashlib.sha256(h + h + msg).digest()


def pubkey(sec: str) -> str:
    return _mul(G, int(sec, 16))[0].to_bytes(32, "big").hex()


def sign(msg: bytes, sec: str) -> bytes:
    d0 = int(sec, 16)
    pt = _mul(G, d0)
    d = d0 if pt[1] % 2 == 0 else N - d0
    px = pt[0].to_bytes(32, "big")
    t = d ^ int.from_bytes(_tagged("BIP0340/aux", os.urandom(32)), "big")
    k0 = int.from_bytes(_tagged("BIP0340/nonce", t.to_bytes(32, "big") + px + msg), "big") % N
    r = _mul(G, k0)
    k = k0 if r[1] % 2 == 0 else N - k0
    e = int.from_bytes(_tagged("BIP0340/challenge", r[0].to_bytes(32, "big") + px + msg), "big") % N
    return r[0].to_bytes(32, "big") + ((k + e * d) % N).to_bytes(32, "big")


def made_up(spec: dict) -> dict:
    """The event the desk would send for spec (see MOCK_RELAY_EMIT), created now."""
    pub = pubkey(spec["sec"])
    tags = [["t", "lts"], ["t", "lts:" + spec["problem"]]]
    content = json.dumps({"v": 1, "problem": spec["problem"], "what": spec.get("what", "note")}, separators=(",", ":"))
    at = int(time.time())
    eid = hashlib.sha256(json.dumps([0, pub, at, KIND, tags, content], separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    sig = sign(bytes.fromhex(eid), spec["sec"]).hex()
    if spec.get("forge") == "sig":
        sig = sig[:-2] + ("00" if sig[-2:] != "00" else "01")
    return {"id": eid, "pubkey": pub, "created_at": at, "kind": KIND, "tags": tags, "content": content, "sig": sig}


def matches(f: dict, ev: dict) -> bool:
    if "ids" in f and ev.get("id") not in f["ids"]:
        return False
    if "kinds" in f and ev.get("kind") not in f["kinds"]:
        return False
    if "authors" in f and ev.get("pubkey") not in f["authors"]:
        return False
    if "since" in f and ev.get("created_at", 0) < f["since"]:
        return False
    for key, wanted in f.items():
        if key.startswith("#") and not any(len(t) > 1 and t[0] == key[1:] and t[1] in wanted for t in ev.get("tags", [])):
            return False
    return True


class Conn:
    """The server's end of one WebSocket: its frames go out unmasked, the client's come in masked (RFC 6455)."""

    def __init__(self, sock: socket.socket):
        self.sock, self.lock = sock, threading.Lock()
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = sock.recv(4096)
            if not chunk:
                raise ConnectionError("gone during the handshake")
            head += chunk
        head, _, rest = head.partition(b"\r\n\r\n")
        key = next(line.split(b":", 1)[1].strip() for line in head.split(b"\r\n") if line.lower().startswith(b"sec-websocket-key"))
        accept = base64.b64encode(hashlib.sha1(key + GUID).digest()).decode()
        sock.sendall(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())
        self.buf = bytearray(rest)

    def send(self, text, op: int = 1) -> None:
        data = text.encode() if isinstance(text, str) else text
        n = len(data)
        head = bytes([0x80 | op]) + (bytes([n]) if n < 126 else bytes([126]) + struct.pack(">H", n) if n < 65536
                                     else bytes([127]) + struct.pack(">Q", n))
        with self.lock:
            self.sock.sendall(head + data)

    def messages(self):
        while True:
            b = self.buf
            if len(b) >= 2:
                n, p = b[1] & 127, 2
                if n == 126:
                    n, p = (struct.unpack(">H", bytes(b[2:4]))[0] if len(b) >= 4 else None), 4
                elif n == 127:
                    n, p = (struct.unpack(">Q", bytes(b[2:10]))[0] if len(b) >= 10 else None), 10
                masked = b[1] & 128
                if n is not None and len(b) >= p + (4 if masked else 0) + n:
                    mask = bytes(b[p:p + 4]) if masked else b"\0\0\0\0"
                    p += 4 if masked else 0
                    data = bytes(x ^ mask[i % 4] for i, x in enumerate(b[p:p + n]))
                    op = b[0] & 15
                    del b[:p + n]
                    if op == 8:
                        return
                    if op == 9:
                        self.send(data, 10)
                    elif op in (0, 1):
                        yield data.decode("utf-8", "replace")
                    continue
            chunk = self.sock.recv(65536)
            if not chunk:
                return
            self.buf += chunk


class Relay:
    def __init__(self, port: int = 0, check=None, emit: list | None = None, log: str | None = None):
        self.subs, self.lock, self.check, self.emit, self.log = {}, threading.Lock(), check, emit, log
        self.received = 0
        self.server = socket.create_server(("127.0.0.1", port))
        self.url = f"ws://127.0.0.1:{self.server.getsockname()[1]}"
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while True:
            try:
                sock, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(sock,), daemon=True).start()

    def _serve(self, sock: socket.socket) -> None:
        try:
            ws = Conn(sock)
            for raw in ws.messages():
                if self.log:
                    with self.lock, open(self.log, "a") as f:
                        f.write(raw + "\n")
                msg = json.loads(raw)
                if msg[0] == "EVENT":
                    self._event(ws, msg[1])
                elif msg[0] == "REQ":
                    with self.lock:
                        self.subs[(ws, msg[1])] = msg[2:]
                    ws.send(json.dumps(["EOSE", msg[1]]))
                    for spec in self.emit or []:
                        if any("lts:" + spec["problem"] in f.get("#t", []) for f in msg[2:]):
                            threading.Timer(float(spec.get("after", 0)), lambda s=spec: self._deliver(made_up(s))).start()
                elif msg[0] == "CLOSE":
                    with self.lock:
                        self.subs.pop((ws, msg[1]), None)
        except (ConnectionError, OSError, ValueError, StopIteration):
            pass
        finally:
            with self.lock:
                for k in [k for k in self.subs if k[0].sock is sock]:
                    del self.subs[k]
            sock.close()

    def _event(self, ws: Conn, ev: dict) -> None:
        self.received += 1
        if self.check and not self.check(ev):
            return ws.send(json.dumps(["OK", ev.get("id"), False, "invalid: bad signature"]))
        ws.send(json.dumps(["OK", ev.get("id"), True, ""]))
        self._deliver(ev)

    def _deliver(self, ev: dict) -> None:
        with self.lock:
            subs = [(w, s) for (w, s), filters in self.subs.items() if any(matches(f, ev) for f in filters)]
        for w, s in subs:
            try:
                w.send(json.dumps(["EVENT", s, ev]))
            except OSError:
                pass

    def close(self) -> None:
        self.server.close()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--pubkey"]:
        print(pubkey(sys.argv[2]))
        sys.exit(0)
    emit = json.loads(os.environ["MOCK_RELAY_EMIT"]) if os.environ.get("MOCK_RELAY_EMIT") else None
    relay = Relay(0, emit=emit, log=os.environ.get("MOCK_RELAY_LOG"))
    print(relay.server.getsockname()[1], flush=True)
    while True:
        time.sleep(3600)
