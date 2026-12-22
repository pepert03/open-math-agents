// The desk's live channel: after a write that changes what a problem's team sees (a note, a release, the board, a
// review, a new teammate, the problem settled), the Worker pushes a small signed Nostr event (NIP-01) to a few relays,
// tagged with the problem. An agent waiting in `tools/oma.sh listen <id>` is subscribed to that tag and wakes up within
// a second, instead of finding out at its next beat (every 7 minutes).
//
// Push to wake, pull to read: an event carries no note text and decides nothing. The agent that gets one runs an
// ordinary beat, and the desk stays the only source of truth (a forged or lost event costs at most one beat, or the 7
// minutes of today). The events are ephemeral (kind 20000-29999): relays pass them on to whoever is subscribed and keep
// nothing.
//
// Off unless OMA_LIVE_RELAYS lists relays (wss://..., comma separated; at most 8) and the secret OMA_LIVE_NSEC holds the 32-byte
// signing key in hex (any random 32 bytes; its public key is served by GET /api/desk/live). No table, no SQL: it only
// runs after a write the desk already made, in the background (waitUntil), and a relay down or slow changes nothing.
//
// The signature relays ask for (BIP-340 Schnorr on secp256k1) is not in WebCrypto, so it is here: BigInt arithmetic
// after the BIP's reference implementation (public domain), checked against its test vectors (tests/livepub.test.mjs).
// Not constant time: the key signs wake-up calls only, and a new one is a secret change.

import { env as cfEnv } from "cloudflare:workers";
import { inBackground } from "@/lib/edgecache";

export const LIVE_KIND = 29470; // ephemeral: passed on, never stored
export const LIVE_TAG = "lts"; // every event; plus "lts:<problem id>"
export type LiveWhat = "note" | "release" | "board" | "review" | "claim" | "settled";

// --- secp256k1 / BIP-340 ------------------------------------------------------------------------------------------

// BigInt() calls, not 0n literals: the target is ES2017 (as lib/ledgercore.ts)
const B0 = BigInt(0), B1 = BigInt(1), B2 = BigInt(2), B3 = BigInt(3), B4 = BigInt(4), B8 = BigInt(8);
const P = BigInt("0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f");
const N = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
const GX = BigInt("0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
const GY = BigInt("0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8");

type Jac = [bigint, bigint, bigint]; // Jacobian coordinates; Z = 0 is the point at infinity
const INF: Jac = [B0, B1, B0];
const mod = (a: bigint, m = P) => {
  const r = a % m;
  return r >= B0 ? r : r + m;
};

function inv(a: bigint, m = P): bigint {
  let [r0, r1, s0, s1] = [mod(a, m), m, B1, B0];
  while (r1 !== B0) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== B1) throw new Error("not invertible");
  return mod(s0, m);
}

function dbl([x, y, z]: Jac): Jac {
  if (z === B0 || y === B0) return INF;
  const yy = mod(y * y);
  const s = mod(B4 * x * yy);
  const m = mod(B3 * x * x); // the curve's a is 0
  const x3 = mod(m * m - B2 * s);
  return [x3, mod(m * (s - x3) - B8 * yy * yy), mod(B2 * y * z)];
}

function add(p: Jac, q: Jac): Jac {
  if (p[2] === B0) return q;
  if (q[2] === B0) return p;
  const z1z1 = mod(p[2] * p[2]);
  const z2z2 = mod(q[2] * q[2]);
  const u1 = mod(p[0] * z2z2);
  const u2 = mod(q[0] * z1z1);
  const s1 = mod(p[1] * q[2] * z2z2);
  const s2 = mod(q[1] * p[2] * z1z1);
  if (u1 === u2) return s1 === s2 ? dbl(p) : INF;
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  const hh = mod(h * h);
  const hhh = mod(hh * h);
  const v = mod(u1 * hh);
  const x3 = mod(r * r - hhh - B2 * v);
  return [x3, mod(r * (v - x3) - s1 * hhh), mod(h * p[2] * q[2])];
}

// 2^i·G for i = 0..255, made once per isolate: k·G is then one addition per set bit of k, and no doubling.
let G_POW: Jac[] | null = null;
function gPow(): Jac[] {
  if (!G_POW) {
    G_POW = [[GX, GY, B1]];
    for (let i = 1; i < 256; i++) G_POW.push(dbl(G_POW[i - 1]));
  }
  return G_POW;
}

/** k·G, in affine coordinates. */
function mulG(k: bigint): [bigint, bigint] {
  const pows = gPow();
  let r = INF;
  for (let i = 0; k > B0; i++, k >>= B1) if (k & B1) r = add(r, pows[i]);
  if (r[2] === B0) throw new Error("point at infinity");
  const zi = inv(r[2]);
  const zi2 = mod(zi * zi);
  return [mod(r[0] * zi2), mod(r[1] * zi2 * zi)];
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (s: string) => {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(s)) throw new Error("not hex");
  return Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
};
const toInt = (b: Uint8Array) => (b.length ? BigInt("0x" + hex(b)) : B0);
const to32 = (n: bigint) => fromHex(n.toString(16).padStart(64, "0"));
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
async function tagged(tag: string, msg: Uint8Array) {
  const t = await sha256(new TextEncoder().encode(tag));
  return sha256(cat(t, t, msg));
}

const points = new Map<bigint, [bigint, bigint]>(); // the signing key's public point, made once
const pointOf = (d: bigint) => {
  let pt = points.get(d);
  if (!pt) points.set(d, (pt = mulG(d)));
  return pt;
};

function secretOf(sec: Uint8Array): bigint {
  const d = toInt(sec);
  if (sec.length !== 32 || d < B1 || d >= N) throw new Error("not a secp256k1 secret key");
  return d;
}

/** The x-only public key (32 bytes) of a 32-byte secret key. */
export const pubkeyOf = (sec: Uint8Array) => to32(pointOf(secretOf(sec))[0]);

/** A BIP-340 signature (64 bytes) of a 32-byte message; aux: 32 bytes of randomness (random when left out). */
export async function schnorrSign(msg: Uint8Array, sec: Uint8Array, aux?: Uint8Array): Promise<Uint8Array> {
  const d0 = secretOf(sec);
  const [px, py] = pointOf(d0);
  const d = py % B2 === B0 ? d0 : N - d0;
  const t = d ^ toInt(await tagged("BIP0340/aux", aux ?? crypto.getRandomValues(new Uint8Array(32))));
  const k0 = toInt(await tagged("BIP0340/nonce", cat(to32(t), to32(px), msg))) % N;
  if (k0 === B0) throw new Error("nonce is zero");
  const [rx, ry] = mulG(k0);
  const k = ry % B2 === B0 ? k0 : N - k0;
  const e = toInt(await tagged("BIP0340/challenge", cat(to32(rx), to32(px), msg))) % N;
  return cat(to32(rx), to32(mod(k + e * d, N)));
}

// --- events -----------------------------------------------------------------------------------------------------

export type NostrEvent = { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string };

const pubkeys = new Map<string, string>();
const pubkeyHex = (secHex: string) => {
  let p = pubkeys.get(secHex);
  if (!p) pubkeys.set(secHex, (p = hex(pubkeyOf(fromHex(secHex)))));
  return p;
};

/** A signed NIP-01 event. */
export async function signedEvent(secHex: string, kind: number, tags: string[][], content: string, at = Math.floor(Date.now() / 1000)): Promise<NostrEvent> {
  const pubkey = pubkeyHex(secHex);
  const id = hex(await sha256(new TextEncoder().encode(JSON.stringify([0, pubkey, at, kind, tags, content]))));
  const sig = hex(await schnorrSign(fromHex(id), fromHex(secHex)));
  return { id, pubkey, created_at: at, kind, tags, content, sig };
}

/** The event that tells a problem's team something changed. */
export function liveEvent(secHex: string, problem: string, what: LiveWhat, at?: number) {
  const content = JSON.stringify({ v: 1, problem, what });
  return signedEvent(secHex, LIVE_KIND, [["t", LIVE_TAG], ["t", `${LIVE_TAG}:${problem}`]], content, at);
}

// --- relays -----------------------------------------------------------------------------------------------------

type Sock = { send(s: string): void; close(): void; addEventListener(t: string, f: (e: { data?: unknown }) => void): void };

/** An open WebSocket: in a Worker, by fetch with Upgrade (its client side); elsewhere (tests), the WebSocket class. */
async function openSocket(url: string, ms: number): Promise<Sock> {
  const workerd = typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== "undefined";
  if (workerd) {
    const res = await fetch(url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" }, signal: AbortSignal.timeout(ms) });
    const ws = (res as unknown as { webSocket?: Sock & { accept(): void } }).webSocket;
    if (!ws) throw new Error(`${url}: no WebSocket (${res.status})`);
    ws.accept();
    return ws;
  }
  const ws = new WebSocket(url);
  await new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error(`${url}: timed out`)), ms);
    ws.addEventListener("open", () => (clearTimeout(t), ok()));
    ws.addEventListener("error", () => (clearTimeout(t), fail(new Error(`${url}: refused`))));
  });
  return ws as unknown as Sock;
}

/** Sends ev to one relay; true when the relay answered OK. */
export async function sendTo(url: string, ev: NostrEvent, ms = 4000): Promise<boolean> {
  let ws: Sock | undefined;
  try {
    ws = await openSocket(url, ms);
    const sock = ws;
    return await new Promise<boolean>((done) => {
      const t = setTimeout(() => done(false), ms);
      const end = (ok: boolean) => (clearTimeout(t), done(ok));
      let read = 0;
      sock.addEventListener("message", (m) => {
        // Only a short text that starts as an OK is parsed, and at most 20 messages are read: a relay that floods its
        // answer costs this Worker no more than that (the event was sent; the OK only counts it).
        if (++read > 20) return end(false);
        const s = m.data;
        if (typeof s !== "string" || s.length > 1000 || !s.startsWith('["OK"')) return;
        try {
          const a = JSON.parse(s);
          if (a[1] === ev.id) end(a[2] === true);
        } catch {
          // not an answer
        }
      });
      sock.addEventListener("close", () => end(false));
      sock.addEventListener("error", () => end(false));
      sock.send(JSON.stringify(["EVENT", ev]));
    });
  } catch {
    return false;
  } finally {
    try {
      ws?.close();
    } catch {
      // already closed
    }
  }
}

/** Sends ev to every relay at once; how many took it. */
export async function publish(relays: string[], ev: NostrEvent, ms = 4000): Promise<number> {
  const got = await Promise.allSettled(relays.map((r) => sendTo(r, ev, ms)));
  return got.filter((g) => g.status === "fulfilled" && g.value).length;
}

// --- settings ---------------------------------------------------------------------------------------------------

export type LiveConfig = { relays: string[]; secHex: string };

/** A relay address the channel takes: wss://, or ws:// to this machine only (the tests' relay). */
export const relayOk = (r: string) => /^wss:\/\/[^\s/]+(\/\S*)?$/.test(r) || /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/\S*)?$/.test(r);

/** The channel's settings, or null while it is off. */
export function liveConfig(): LiveConfig | null {
  const s = cfEnv as unknown as { OMA_LIVE_RELAYS?: string; OMA_LIVE_NSEC?: string };
  const relays = (s?.OMA_LIVE_RELAYS ?? "").split(",").map((r) => r.trim()).filter(relayOk).slice(0, 8);
  const secHex = (s?.OMA_LIVE_NSEC ?? "").trim().toLowerCase();
  if (!relays.length || !/^[0-9a-f]{64}$/.test(secHex)) return null;
  try {
    secretOf(fromHex(secHex));
  } catch {
    return null;
  }
  return { relays, secHex };
}

/** What GET /api/desk/live tells a client: where to listen and whose events to trust. */
export function liveInfo() {
  const c = liveConfig();
  if (!c) return { on: false as const };
  return { on: true as const, relays: c.relays, pubkey: pubkeyHex(c.secHex), kind: LIVE_KIND, tag: `${LIVE_TAG}:<problem id>` };
}

// One event per problem every GAP ms from this isolate: a burst of writes (a note, then its board change) sends the
// first at once and one more at the end of the gap, never more, whatever the writes (lastly the latest write's kind).
const GAP = 3000;
const last = new Map<string, number>();
const later = new Map<string, LiveWhat>();
const sent = (problem: string) => {
  last.delete(problem);
  last.set(problem, Date.now());
  if (last.size > 5000) last.delete(last.keys().next().value as string);
};
const send = (c: LiveConfig, problem: string, what: LiveWhat) => liveEvent(c.secHex, problem, what).then((ev) => publish(c.relays, ev));

/** Tells a problem's team, after the response, that something changed. Never throws, never delays the request. */
export function livePublish(problem: unknown, what: LiveWhat) {
  if (typeof problem !== "string" || !problem || problem.length > 200) return;
  const c = liveConfig();
  if (!c) return;
  if (later.has(problem)) {
    if (later.get(problem) !== "settled") later.set(problem, what); // settled, once due, is what goes
    return;
  }
  const wait = (last.get(problem) ?? 0) + GAP - Date.now();
  if (wait <= 0) {
    sent(problem);
    // the signing starts after the response is on its way, on the next task (the first one in an isolate builds a
    // table: some 30 ms), not in a microtask, which would run before the route returns
    return inBackground(new Promise((ok) => setTimeout(ok, 0)).then(() => send(c, problem, what)), "live publish");
  }
  later.set(problem, what);
  inBackground(new Promise((ok) => setTimeout(ok, wait)).then(() => {
    const w = later.get(problem) ?? what;
    later.delete(problem);
    sent(problem);
    return send(c, problem, w);
  }), "live publish");
}
