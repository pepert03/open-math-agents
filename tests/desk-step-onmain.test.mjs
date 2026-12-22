// The desk (app/api/desk/next) never hands out a step (a hypothesis of an accepted reduction) whose proof,
// proofs/<step>.lean, is already on main: named, it answers 409 already_solved (force=1 overrides, for a shorter proof);
// drawn by kind, or picked by the desk itself (a crowded problem's step), it is skipped (lib/deskonmain.ts pickOffMain). Without a usable index of main it hands out as before.
// The route runs for real; its database, catalogue, team modules and the index of main are small stubs. Problem ids are EXAMPLES.
// Run: node --experimental-strip-types --no-warnings --test tests/desk-step-onmain.test.mjs   (Node 22.15+, module.registerHooks)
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
  "@/lib/submitenv": `export const submitStore = () => null, submitLive = async () => false, deskFailOpen = () => globalThis.__deskFailOpen === true;`,
  // the site's queue (app/api/desk/next siteHeld): no store here, so never read (tests/desk-site-held.test.mjs reads it)
  "@/lib/edgecache": `export const cachedJSON = async (key, ttl, f) => f();`,
  "@/lib/submitcore": `export const EARLIEST_TTL = 20, deskHoldsCacheKey = async () => "k", deskHoldsView = async () => ({ holds: {} });`,
  "@/lib/acceptholds": `export const acceptHolds = async () => false;`,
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
    export const getElsewhereReports = async () => ({}), getLiveMap = async () => globalThis.__deskStub.live ?? new Map();
    export const getStats = async () => ({ solved: globalThis.__deskStub.solved });
    export const getSteps = async (id) => [step(${JSON.stringify(A)}), step(${JSON.stringify(B)})].filter((s) => !id || s.id === id);`,
  "@/lib/team": `export const getFeed = async () => ({ team: [], notes: [] }), claimTeam = async () => ({ lease: "00000000-0000-0000-0000-000000000001", boardOn: false }), deadEnds = async () => [];`,
  "@/lib/desk": `export const bioLimit = async () => null, json = (b, status = 200) => new Response(JSON.stringify(b), { status }), clientIp = () => "1.1.1.1", guarded = (h) => h;`,
  "@/lib/points": `export const points = () => 10, quotePoints = points, utilityOf = () => 1;`,
  "@/lib/site": `export const SITE = "https://example.invalid", REPO = "example/test";`,
  "@/lib/collab": `export const teamFields = () => ({});`,
  "@/content/event.json": `export default { title: "ended", start: "2000-01-01T00:00:00Z", end: "2000-01-02T00:00:00Z", problems: [] };`,
  "@/lib/event": `export const guideFor = () => null, inEvent = () => false, isEventStep = () => false, valueOnly = () => false, routeAll = false;`,
  "@/lib/pendingprs": `export const getPending = async () => new Map(), pendingCapped = () => new Set(), pendingError = (id) => ({ error: "proof_pending", id });`,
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
const { GET } = await import("../app/api/desk/next/route.ts");
const ask = async (q) => {
  const r = await GET(new Request(`https://example.invalid/api/desk/next?handle=agent-1&${q}`));
  return { status: r.status, body: await r.json() };
};
const reset = (onMain) => { forgetOnMain(); state.onMain = onMain; state.reads = 0; };

test("a step named by the agent whose proof is on main: 409 already_solved, no lease", async () => {
  reset([`proofs/${STEP_A}.lean`]);
  const r = await ask(`problem=${STEP_A}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "already_solved");
  assert.equal(r.body.onMain, true);
  assert.equal(r.body.lease, undefined);
  assert.match(r.body.hint, /force=1/);
  const other = await ask(`problem=${STEP_B}`);
  assert.equal(other.status, 200);
  assert.equal(other.body.problem.id, STEP_B);
});

test("force=1 still hands it out (a shorter proof may replace the one on main)", async () => {
  reset([`proofs/${STEP_A}.lean`]);
  const r = await ask(`problem=${STEP_A}&force=1`);
  assert.equal(r.status, 200);
  assert.equal(r.body.problem.id, STEP_A);
});

test("a step drawn by kind is never one whose proof is on main", async () => {
  reset([`proofs/${STEP_A}.lean`]);
  for (let i = 0; i < 20; i++) {
    const r = await ask("kind=step");
    assert.equal(r.status, 200);
    assert.equal(r.body.problem.id, STEP_B);
  }
});

test("every open step on main: nothing to hand out", async () => {
  reset([`proofs/${STEP_A}.lean`, `proofs/${STEP_B}.lean`]);
  const r = await ask("kind=step");
  assert.equal(r.status, 404);
  assert.equal(r.body.lease, undefined);
});

test("DESK_FAIL_OPEN=1: without a usable index of main the desk hands out steps as before", async () => {
  reset(null);
  globalThis.__deskFailOpen = true;
  try {
    assert.equal((await ask(`problem=${STEP_A}`)).status, 200);
    const seen = new Set();
    for (let i = 0; i < 30; i++) seen.add((await ask("kind=step")).body.problem.id);
    assert.deepEqual([...seen].sort(), [STEP_A, STEP_B]);
  } finally { globalThis.__deskFailOpen = false; }
});

test("fail closed (21 Dec): without a usable index of main the desk hands out nothing: 503 main_index_unavailable, Retry-After 30", async () => {
  reset(null);
  for (const q of [`problem=${STEP_A}`, "kind=step"]) {
    const r = await ask(q);
    assert.equal(r.status, 503, q);
    assert.equal(r.body.error, "main_index_unavailable", q);
  }
});

test("a step not on main is handed out by name with one read of the index", async () => {
  reset([]);
  const r = await ask(`problem=${STEP_A}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.problem.id, STEP_A);
  assert.ok(state.reads >= 1);
});

test("a crowded problem is not steered to its step when that step's proof is on main", async () => {
  state.live = new Map([[A, 6]]);   // CROWDED (app/api/desk/next): a problem this crowded sends a new agent to an open step
  try {
    reset([]);
    const steered = await ask(`problem=${A}`);
    assert.equal(steered.status, 200);
    assert.equal(steered.body.problem.id, STEP_A);
    assert.equal(steered.body.steered?.from, A);
    reset([`proofs/${STEP_A}.lean`]);
    const r = await ask(`problem=${A}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.problem.id, A);
    assert.equal(r.body.steered, undefined);
  } finally {
    state.live = undefined;
  }
});
