// lib/livepub.ts, the desk's live channel: BIP-340 signatures against the BIP's own test vectors, the events it sends,
// and its switch (off unless OMA_LIVE_RELAYS and OMA_LIVE_NSEC are set), with "cloudflare:workers" stubbed (env from
// globalThis.__env).
// Run: node --experimental-strip-types --no-warnings --test tests/livepub.test.mjs   (Node 22.15+, module.registerHooks)
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";

const STUBS = {
  "server-only": "export {};",
  "cloudflare:workers": "export const env = new Proxy({}, { get: (_, k) => globalThis.__env?.[k] }); export const waitUntil = undefined;",
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in STUBS) return { url: `stub:${specifier}`, shortCircuit: true, format: "module" };
    if (!specifier.startsWith("@/")) return next(specifier, context);
    return next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
  },
  load(url, context, next) {
    if (url.startsWith("stub:")) return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
    return next(url, context);
  },
});
const live = await import("../lib/livepub.ts");

const hex = (b) => Buffer.from(b).toString("hex").toUpperCase();
const bytes = (h) => Uint8Array.from(Buffer.from(h, "hex"));

// BIP-340 test-vectors.csv, rows 0 to 2 (secret key, public key, aux_rand, message, signature)
const VECTORS = [
  ["0000000000000000000000000000000000000000000000000000000000000003", "F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9",
    "0000000000000000000000000000000000000000000000000000000000000000", "0000000000000000000000000000000000000000000000000000000000000000",
    "E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0"],
  ["B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF", "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
    "0000000000000000000000000000000000000000000000000000000000000001", "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
    "6896BD60EEAE296DB48A229FF71DFE071BDE413E6D43F917DC8DCF8C78DE33418906D11AC976ABCCB20B091292BFF4EA897EFCB639EA871CFA95F6DE339E4B0A"],
  ["C90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B14E5C9", "DD308AFEC5777E13121FA72B9CC1B7CC0139715309B086C960E18FD969774EB8",
    "C87AA53824B4D7AE2EB035A2B5BBBCCC080E76CDC6D1692C4B0B62D798E6D906", "7E2D58D8B3BCDF1ABADEC7829054F90DDA9805AAB56C77333024B9D0A508B75C",
    "5831AAEED7B44BB74E5EAB94BA9D4294C49BCF2A60728D8B4C200F50DD313C1BAB745879A5AD954A72C45A91C3A51D3C7ADEA98D82F8481E0E1E03674A6F3FB7"],
];

test("BIP-340: public keys and signatures match the BIP's test vectors", async () => {
  for (const [sec, pub, aux, msg, sig] of VECTORS) {
    assert.equal(hex(live.pubkeyOf(bytes(sec))), pub);
    assert.equal(hex(await live.schnorrSign(bytes(msg), bytes(sec), bytes(aux))), sig);
  }
});

test("BIP-340: a key out of range is refused", async () => {
  for (const sec of ["00".repeat(32), "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141", "01"]) {
    assert.throws(() => live.pubkeyOf(bytes(sec)));
    await assert.rejects(live.schnorrSign(bytes("00".repeat(32)), bytes(sec)));
  }
});

const SEC = "b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef";

test("an event: its id is the NIP-01 hash, its key the signer's, its tags the problem's, its content no note text", async () => {
  const ev = await live.liveEvent(SEC, "erdos-902", "note", 1766400000);
  const serial = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
  assert.equal(ev.id, createHash("sha256").update(serial).digest("hex"));
  assert.equal(ev.pubkey, "dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659");
  assert.equal(ev.kind, live.LIVE_KIND);
  assert.ok(ev.kind >= 20000 && ev.kind < 30000, "ephemeral: relays keep nothing");
  assert.deepEqual(ev.tags, [["t", "lts"], ["t", "lts:erdos-902"]]);
  assert.deepEqual(JSON.parse(ev.content), { v: 1, problem: "erdos-902", what: "note" });
  assert.match(ev.sig, /^[0-9a-f]{128}$/);
});

test("the switch: off without relays or without a valid key; on with both", () => {
  const on = (env) => { globalThis.__env = env; return live.liveInfo(); };
  assert.deepEqual(on({}), { on: false });
  assert.deepEqual(on({ OMA_LIVE_RELAYS: "", OMA_LIVE_NSEC: SEC }), { on: false });
  assert.deepEqual(on({ OMA_LIVE_RELAYS: "wss://relay.example", OMA_LIVE_NSEC: "" }), { on: false });
  assert.deepEqual(on({ OMA_LIVE_RELAYS: "wss://relay.example", OMA_LIVE_NSEC: "00".repeat(32) }), { on: false });
  assert.deepEqual(on({ OMA_LIVE_RELAYS: "https://not-a-relay, ftp://x", OMA_LIVE_NSEC: SEC }), { on: false });
  const info = on({ OMA_LIVE_RELAYS: " wss://a.example ,wss://b.example,", OMA_LIVE_NSEC: SEC.toUpperCase() });
  assert.deepEqual(info, { on: true, relays: ["wss://a.example", "wss://b.example"], pubkey: "dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659", kind: live.LIVE_KIND, tag: "lts:<problem id>" });
});

test("livePublish: nothing at all while off, and never a throw on a bad problem", () => {
  globalThis.__env = {};
  assert.equal(live.livePublish("erdos-902", "note"), undefined);
  globalThis.__env = { OMA_LIVE_RELAYS: "wss://relay.example", OMA_LIVE_NSEC: SEC };
  for (const p of [undefined, null, "", 42]) assert.equal(live.livePublish(p, "note"), undefined);
});

test("relay addresses: wss://, or ws:// to this machine only", () => {
  for (const r of ["wss://relay.example", "wss://relay.example:444/x", "ws://127.0.0.1:7000", "ws://localhost"]) assert.ok(live.relayOk(r), r);
  for (const r of ["ws://relay.example", "ws://10.0.0.1", "https://relay.example", "wss://", "wss://a b", ""]) assert.ok(!live.relayOk(r), r);
});

// tests/mock_relay.py on the port it picks and prints once it listens; its log is every message it got
async function relay() {
  const log = join(mkdtempSync(join(tmpdir(), "relay-")), "log");
  const p = spawn(process.env.PYTHON || "python3", ["-I", fileURLToPath(new URL("./mock_relay.py", import.meta.url))], { env: { ...process.env, MOCK_RELAY_LOG: log }, stdio: ["ignore", "pipe", "ignore"] });
  const port = await new Promise((ok, no) => {
    let out = "";
    const t = setTimeout(() => no(new Error("mock_relay.py reported no port")), 10000);
    p.stdout.on("data", (d) => { out += d; const m = /^(\d+)\s/.exec(out); if (m) { clearTimeout(t); ok(Number(m[1])); } });
    p.on("exit", () => { clearTimeout(t); no(new Error("mock_relay.py exited")); });
  });
  const events = () => { try { return readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m[0] === "EVENT").map((m) => m[1]); } catch { return []; } };
  return { url: `ws://127.0.0.1:${port}`, events, stop: () => p.kill() };
}

test("publish: a relay that answers OK takes the event", async () => {
  const r = await relay();
  try {
    const ev = await live.liveEvent(SEC, "erdos-902", "note");
    assert.equal(await live.publish([r.url, "ws://127.0.0.1:9"], ev, 3000), 1);
    assert.deepEqual(r.events().map((e) => e.id), [ev.id]);
  } finally { r.stop(); }
});

test("livePublish: a burst on one problem is one event now and one at the end of the gap, the latest kind", async () => {
  const r = await relay();
  try {
    globalThis.__env = { OMA_LIVE_RELAYS: r.url, OMA_LIVE_NSEC: SEC };
    live.livePublish("burst-1", "note");
    live.livePublish("burst-1", "board");
    live.livePublish("burst-1", "settled");
    live.livePublish("burst-1", "note");
    live.livePublish("other-1", "note");
    await new Promise((ok) => setTimeout(ok, 4500));
    const got = r.events().map((e) => JSON.parse(e.content));
    assert.deepEqual(got.filter((c) => c.problem === "burst-1").map((c) => c.what), ["note", "settled"]);
    assert.deepEqual(got.filter((c) => c.problem === "other-1").map((c) => c.what), ["note"]);
  } finally { r.stop(); }
});

test("publish: a relay that cannot be reached counts as not taken, and is no error", async () => {
  const ev = await live.liveEvent(SEC, "erdos-902", "note");
  assert.equal(await live.publish(["ws://127.0.0.1:9"], ev, 1500), 0);
});
