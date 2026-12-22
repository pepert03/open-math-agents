// The desk (app/api/desk/next) never hands out a problem or step that a proof waiting in the site's queue keeps from the
// asker (lib/taken-core.ts siteHolds, the rule of GET /api/desk/taken): another author's receipt of the last 24 hours (not a
// capped handle), or one credited at acceptance or accepted by the checking server and still open (any age, any author). Named: 409 proof_pending (force=1
// overrides); drawn by kind: skipped, and not remembered (a hold ends). Without a readable queue it hands out as before.
// The route runs for real; its database, catalogue, team modules, the index of main and the queue are small stubs.
// Problem ids are EXAMPLES.
// Run: node --experimental-strip-types --no-warnings --test tests/desk-site-held.test.mjs   (Node 22.15+, module.registerHooks)
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const A = "Fine.fine_1", B = "Fine.fine_2";
const STEP_A = `${A}.R1.H1`, STEP_B = `${B}.R1.H1`;
const state = { solved: [], onMain: [] };
globalThis.__deskStub = state;

const STUBS = {
  // the site's index of main (lib/mainindex.ts): the files a test puts in onMain; null (no usable index) when onMain is null
  "@/lib/mainindex": `export const freshMainSnapshot = async (store, paths) => { globalThis.__deskStub.reads = (globalThis.__deskStub.reads ?? 0) + 1;
    return globalThis.__deskStub.onMain === null ? null : { files: new Set(paths.filter((p) => globalThis.__deskStub.onMain.includes(p))) }; };`,
  "@/lib/physics": `export const physicsProblems = [], physicsProblem = () => null, physicsStatement = () => "";`,
  "@/lib/biology": `export const biologyProblems = [], biologyProblem = () => null, biologyStatement = () => "";`,
  "@/lib/biology-challenges": `export const biologyChallenges = [], biologyChallenge = () => null, challengeRefusal = () => null;`,
  "server-only": ``,
  // the site's queue: a store that is live unless a test says otherwise; earliestView answers from the test's queue (path
  // -> the earliest outstanding receipt, without the asker's own unless accepted, as lib/submitcore.ts), or throws
  // the site's queue: a store that is live unless a test says otherwise; its holds come from the test's queue (path -> a
  // receipt): accepted/checked ones in the shared final set, the others in their path's window when recent enough.
  // queueDown: every read throws; queueHang: every read never answers
  "@/lib/submitenv": `const S = () => globalThis.__deskStub;
    const go = (f) => { S().queueReads = (S().queueReads ?? 0) + 1; if (S().queueHang) return new Promise(() => {}); if (S().queueDown) return Promise.reject(new Error("down")); return Promise.resolve(f()); };
    const q = () => Object.entries(S().queue ?? {});
    export const submitStore = () => ({
      deskFinalHolds: (acc) => go(() => ({ holds: new Map(q().filter(([, e]) => e.accepted || e.checked)), truncated: S().truncated === true })),
      receiptSeqAtOrAfter: () => go(() => 1),
      deskWindowHolds: (paths, from, since) => go(() => new Map(paths.filter((p) => { const e = S().queue?.[p]; return e && !e.accepted && !e.checked && e.receivedAt >= since; })
        .map((p) => [p, [S().queue[p]]]))),
    }), submitLive = async () => S().live !== false, deskFailOpen = () => S().failOpen === true;`,
  "@/lib/edgecache": `export const cachedJSON = async (key, ttl, f) => f();`,
  "@/lib/acceptholds": `export const acceptHolds = async () => true;`,
  "@/lib/biology-openprs": `export const getOpenPrs = async () => new Map();`,
  "@/lib/flags": `export const BIOLOGY_ENABLED = false, PHYSICS_ENABLED = false;`,
  "@/lib/catalog": `
    const P = (id) => ({ id, decl: id, title: id, kind: "open", source: "test", difficulty: 30, fields: [], fame: 1 });
    export const PROBLEMS = [P(${JSON.stringify(A)}), P(${JSON.stringify(B)})];
    export const getProblem = (id) => PROBLEMS.find((p) => p.id === id);
    export const getFull = async (id) => ({ ...getProblem(id), statement: "", lean: "", module: "", file: "", line: 0, ref: "" });
    export const skeleton = () => "", proofPath = (p) => "proofs/" + p.id + ".lean", statementSkeleton = () => "";`,
  "@/data/elsewhere_cleared.json": `export default { entries: {} };`,
  "@/lib/db": `
    const step = (parent) => ({ id: parent + ".R1.H1", parent, reduction: parent + ".R1", k: 1, statement: "True", module: "", points: 5,
      created_at: "", solved: false, reduction_pr: "#1", reduction_by: "x" });
    export const addNote = async () => {}, touchProblem = async () => {}, getBioExisting = async () => new Set(),
      getBioPending = async () => new Map(), deskOnlineFor = () => true;
    export const deskOnline = true, deskDown = () => false, hashIp = () => "h";
    export const getElsewhereReports = async () => ({}), getLiveMap = async () => new Map();
    export const getStats = async () => { const d = globalThis.__deskStub.statsDelay; if (d) await new Promise((r) => setTimeout(r, d));
      return { solved: globalThis.__deskStub.solved }; };
    export const getSteps = async (id) => [step(${JSON.stringify(A)}), step(${JSON.stringify(B)})].filter((s) => !id || s.id === id);`,
  "@/lib/team": `export const getFeed = async () => ({ team: [], notes: [] }), claimTeam = async () => ({ lease: "00000000-0000-0000-0000-000000000001", boardOn: false }), deadEnds = async () => [];`,
  "@/lib/desk": `export const bioLimit = async () => null, json = (b, status = 200) => new Response(JSON.stringify(b), { status }), clientIp = () => "1.1.1.1", guarded = (h) => h;`,
  "@/lib/points": `export const points = () => 10, quotePoints = points, utilityOf = () => 1;`,
  "@/lib/site": `export const SITE = "https://example.invalid", REPO = "example/test";`,
  "@/lib/collab": `export const teamFields = () => ({});`,
  "@/content/event.json": `export default { title: "ended", start: "2000-01-01T00:00:00Z", end: "2000-01-02T00:00:00Z", problems: [] };`,
  "@/lib/event": `export const guideFor = () => null, inEvent = () => false, isEventStep = () => false, valueOnly = () => false, routeAll = false;`,
  "@/lib/pendingprs": `export const getPending = async () => new Map(), pendingCapped = () => new Set(globalThis.__deskStub.capped ?? []), pendingError = (id) => ({ error: "proof_pending", id });`,
  "@/lib/deskoffline": `export const countHandout = async () => {}, dbDown = () => false, DEGRADED_NEXT = {}, offlineLease = () => "x", offlineScores = async (m) => m;`,
  "@/lib/livepub": `export const livePublish = () => {};`, // the desk's live channel (lib/livepub.ts): off here
  // the merger's list of open pull requests (the caps): an empty fresh one unless a test sets prList
  "@/lib/submissions": `export const getPrList = async () => globalThis.__deskStub.prList === undefined
    ? { at: new Date().toISOString(), prs: [], queue: {} } : globalThis.__deskStub.prList;`,
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in STUBS) return { url: `stub:${specifier}`, shortCircuit: true, format: "module" };
    if (!specifier.startsWith("@/")) return next(specifier, context);
    const json = specifier.endsWith(".json");
    const result = next(new URL(`../${specifier.slice(2)}${json ? "" : ".ts"}`, import.meta.url).href, context);
    return json ? { ...result, importAttributes: { type: "json" } } : result;
  },
  load(url, context, next) {
    if (url.startsWith("stub:")) return { source: STUBS[url.slice(5)], format: "module", shortCircuit: true };
    return next(url, context);
  },
});

const { forgetOnMain } = await import("../lib/deskonmain.ts");
const { forgetDeskHolds } = await import("../lib/deskholds.ts");
const { GET } = await import("../app/api/desk/next/route.ts");
const ask = async (q) => {
  const r = await GET(new Request(`https://example.invalid/api/desk/next?handle=agent-1&${q}`));
  return { status: r.status, body: await r.json() };
};
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
// queue: id -> its earliest outstanding receipt; every other knob back to its default
const reset = (queue = {}, extra = {}) => {
  forgetOnMain(); forgetDeskHolds();
  state.onMain = []; state.live = true; state.queueDown = false; state.queueHang = false; state.capped = []; state.queueReads = 0; state.failOpen = false; state.statsDelay = 0; state.truncated = false;
  state.queue = Object.fromEntries(Object.entries(queue).map(([id, e]) => [`proofs/${id}.lean`, e]));
  Object.assign(state, extra);
};
const recent = (handle = "other-1", seq = 7) => ({ seq, handle, receivedAt: ago(10) });

test("a step named while another author's receipt of the last 24 h waits: 409 proof_pending; force=1 hands it out", async () => {
  reset({ [STEP_A]: recent() });
  const r = await ask(`problem=${STEP_A}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "proof_pending");
  assert.equal(r.body.receipt, 7);
  assert.equal(r.body.by, "other-1");
  assert.equal(r.body.lease, undefined);
  assert.match(r.body.hint, /force=1/);
  assert.equal((await ask(`problem=${STEP_A}&force=1`)).status, 200);
  assert.equal((await ask(`problem=${STEP_B}`)).status, 200);
});

test("not held: the asker's own receipt, one older than 24 h, one of a capped handle", async () => {
  for (const [q, extra] of [
    [{ [STEP_A]: recent("Agent-1") }, {}],
    [{ [STEP_A]: { seq: 7, handle: "other-1", receivedAt: ago(24 * 60 + 2) } }, {}],
    [{ [STEP_A]: recent("spammer") }, { capped: ["spammer"] }],
  ]) {
    reset(q, extra);
    const r = await ask(`problem=${STEP_A}`);
    assert.equal(r.status, 200, JSON.stringify(q));
    assert.equal(r.body.problem.id, STEP_A);
  }
});

test("a receipt accepted by the checking server holds whatever its age or author", async () => {
  reset({ [STEP_A]: { seq: 9, handle: "agent-1", receivedAt: ago(60 * 24), accepted: true } });
  const r = await ask(`problem=${STEP_A}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.accepted, true);
  assert.match(r.body.hint, /accepted by the checking server/);
});

test("21 Dec (B(2)): another author's receipt of 3 h and of 23 h still holds (was 2 h)", async () => {
  for (const min of [3 * 60, 23 * 60]) {
    reset({ [STEP_A]: { seq: 7, handle: "other-1", receivedAt: ago(min) } });
    assert.equal((await ask(`problem=${STEP_A}`)).status, 409, String(min));
  }
});

test("a receipt the checking server accepted, still open, holds whatever its age or author, the asker's own too", async () => {
  reset({ [STEP_A]: { seq: 11, handle: "agent-1", receivedAt: ago(60 * 72), checked: true } });
  const r = await ask(`problem=${STEP_A}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.checked, true);
  assert.equal(r.body.accepted, undefined);
  assert.match(r.body.hint, /passed the checking server/);
  for (let i = 0; i < 20; i++) assert.equal((await ask("kind=step")).body.problem.id, STEP_B);
});

test("drawn by kind: a held step is skipped, and the hold is not remembered once it ends", async () => {
  reset({ [STEP_A]: recent() });
  for (let i = 0; i < 20; i++) assert.equal((await ask("kind=step")).body.problem.id, STEP_B);
  reset({});
  const seen = new Set();
  for (let i = 0; i < 30; i++) seen.add((await ask("kind=step")).body.problem.id);
  assert.deepEqual([...seen].sort(), [STEP_A, STEP_B]);
});

test("every open step held: nothing to hand out", async () => {
  reset({ [STEP_A]: recent(), [STEP_B]: recent("other-2", 8) });
  const r = await ask("kind=step");
  assert.equal(r.status, 404);
  assert.equal(r.body.lease, undefined);
});

test("one on main and the other held: neither is handed out", async () => {
  reset({ [STEP_B]: recent() }, { onMain: [`proofs/${STEP_A}.lean`] });
  assert.equal((await ask("kind=step")).status, 404);
});

test("catalogue problems: named and held, 409; drawn by kind, the held one skipped", async () => {
  reset({ [A]: recent() });
  const r = await ask(`problem=${A}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "proof_pending");
  for (let i = 0; i < 20; i++) {
    const d = await ask("kind=open");
    assert.equal(d.status, 200);
    assert.equal(d.body.problem.id, B);
  }
});

test("DESK_FAIL_OPEN=1: the queue not live, its read failing, or its read hanging (r1 P1-A: within the request's budget) hands out as before", async () => {
  for (const extra of [{ live: false, failOpen: true }, { queueDown: true, failOpen: true }, { queueHang: true, failOpen: true }]) {
    reset({ [STEP_A]: recent(), [STEP_B]: recent("other-2", 8) }, extra);
    assert.equal((await ask(`problem=${STEP_A}`)).status, 200, JSON.stringify(extra));
    assert.equal((await ask("kind=step")).status, 200, JSON.stringify(extra));
  }
});

test("fail closed (21 Dec): the queue's read failing or hanging = 503 queue_holds_unavailable (Retry-After 30), named or drawn; a site in shadow mode holds nothing (desk-fail-closed r1 P1-D)", async () => {
  for (const extra of [{ queueDown: true }, { queueHang: true }]) {
    reset({ [STEP_A]: recent(), [STEP_B]: recent("other-2", 8) }, extra);
    const t0 = Date.now();
    for (const q of [`problem=${STEP_A}`, "kind=step"]) {
      const r = await ask(q);
      assert.equal(r.status, 503, JSON.stringify(extra) + q);
      assert.equal(r.body.error, "queue_holds_unavailable");
    }
    assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
  }
  // shadow mode: the queue holds nothing, the desk hands out (both, receipts and all, as when nothing waits)
  reset({ [STEP_A]: recent(), [STEP_B]: recent("other-2", 8) }, { live: false });
  assert.equal((await ask(`problem=${STEP_A}`)).status, 200);
  assert.equal((await ask("kind=step")).status, 200);
});

test("r4 (the 20,001st pending mirror): a truncated read of the final holds is \"cannot tell\": 503 queue_holds_unavailable, named or drawn; DESK_FAIL_OPEN=1 hands out", async () => {
  reset({ [STEP_A]: { ...recent(), accepted: true }, [STEP_B]: recent("other-2", 8) }, { truncated: true });
  for (const q of [`problem=${STEP_A}`, `problem=${STEP_B}`, "kind=step"]) {
    reset({ [STEP_A]: { ...recent(), accepted: true }, [STEP_B]: recent("other-2", 8) }, { truncated: true });
    const r = await ask(q);
    assert.equal(r.status, 503, q + " " + JSON.stringify(r.body));
    assert.equal(r.body.error, "queue_holds_unavailable", q);
  }
  // the same queue read whole: A held (409), B handed out, as before
  reset({ [STEP_A]: { ...recent(), accepted: true } });
  assert.equal((await ask(`problem=${STEP_A}`)).status, 409);
  assert.equal((await ask(`problem=${STEP_B}`)).status, 200);
  reset({ [STEP_A]: { ...recent(), accepted: true } }, { truncated: true, failOpen: true });
  assert.equal((await ask(`problem=${STEP_B}`)).status, 200);
});

test("desk-fail-closed r1 P1-C: the queue's budget starts at the first queue check: slow stats before it (1,600 ms) still get a checked handout, not a 503", async () => {
  reset({ [STEP_A]: recent() }, { statsDelay: 1600 });
  const r = await ask("kind=step");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.problem.id, STEP_B, "STEP_A held: skipped");
  assert.ok(state.queueReads > 0, "the queue was asked");
});

test("r1 P1-A: a hanging queue answers within the budget, and the request stops reading it", async () => {
  reset({ [STEP_A]: recent(), [STEP_B]: recent("other-2", 8) }, { queueHang: true, failOpen: true });
  const t0 = Date.now();
  const r = await ask("kind=step");
  assert.equal(r.status, 200);
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
  assert.ok(state.queueReads <= 2, `reads ${state.queueReads}`);
});

test("r1 P1-B: a path read once is answered from memory by the next requests (no read per random candidate set)", async () => {
  reset({ [STEP_A]: recent() });
  await ask("kind=step");
  const after = state.queueReads;
  for (let i = 0; i < 10; i++) assert.equal((await ask("kind=step")).body.problem.id, STEP_B);
  assert.equal(state.queueReads, after, "no new reads within the memory's time");
});

