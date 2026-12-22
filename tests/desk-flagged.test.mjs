// The desk (app/api/desk/next) neither offers nor leases a statement flagged in content/open_review.json (or
// community_review.json) "flagged": the merger holds proofs of it (tools/flagged_hold.sh). Run: node --test tests/desk-flagged.test.mjs
// The route runs for real; its database, catalogue and team modules are small stubs, the review files are the real ones.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

const review = JSON.parse(readFileSync(new URL("../content/open_review.json", import.meta.url), "utf8"));
const FLAGGED = Object.keys(review.flagged).find((id) => !(id in review.confirmed));
const CONFIRMED = Object.keys(review.confirmed)[0];
const OK = "Fine.fine_1";
const STEP_F = `${FLAGGED}.R1.H1`, STEP_OK = `${OK}.R1.H1`;
const state = { solved: [] };
globalThis.__deskStub = state;

// (no index of main or queue here: the desk as with DESK_FAIL_OPEN=1; tests/desk-step-onmain.test.mjs covers fail closed)
globalThis.__deskFailOpen = true;
const STUBS = {
  "@/lib/physics": `export const physicsProblems = [], physicsProblem = () => null, physicsStatement = () => "";`,
  "@/lib/biology": `export const biologyProblems = [], biologyProblem = () => null, biologyStatement = () => "";`,
  "@/lib/biology-challenges": `export const biologyChallenges = [], biologyChallenge = () => null, challengeRefusal = () => null;`,
  "server-only": ``,
  "@/lib/submitenv": `export const submitStore = () => null, submitLive = async () => false, deskFailOpen = () => globalThis.__deskFailOpen === true;`,
  // the site's queue (app/api/desk/next siteHeld): no store here, so never read
  "@/lib/edgecache": `export const cachedJSON = async (key, ttl, f) => f();`,
  "@/lib/submitcore": `export const EARLIEST_TTL = 20, deskHoldsCacheKey = async () => "k", deskHoldsView = async () => ({ holds: {} });`,
  "@/lib/acceptholds": `export const acceptHolds = async () => false;`,
  "@/lib/biology-openprs": `export const getOpenPrs = async () => new Map();`,
  "@/lib/flags": `export const BIOLOGY_ENABLED = false, PHYSICS_ENABLED = false;`,
  "@/lib/catalog": `
    const P = (id) => ({ id, decl: id, title: id, kind: "open", source: "test", difficulty: 30, fields: [], fame: 1 });
    export const PROBLEMS = [P(${JSON.stringify(FLAGGED)}), P(${JSON.stringify(OK)})];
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
    export const getStats = async () => ({ solved: globalThis.__deskStub.solved });
    export const getSteps = async (id) => [step(${JSON.stringify(FLAGGED)}), step(${JSON.stringify(OK)})].filter((s) => !id || s.id === id);`,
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

const { statementUnderReview } = await import("../lib/outcome.ts");
const { GET } = await import("../app/api/desk/next/route.ts");
const ask = async (q) => {
  const r = await GET(new Request(`https://example.invalid/api/desk/next?handle=agent-1&${q}`));
  return { status: r.status, body: await r.json() };
};

test("statementUnderReview: flagged and not confirmed only", () => {
  assert.ok(FLAGGED);
  assert.equal(statementUnderReview(FLAGGED), true);
  assert.equal(statementUnderReview(CONFIRMED), false);
  assert.equal(statementUnderReview("No.such_problem"), false);
  assert.equal(statementUnderReview(null), false);
});

test("a flagged problem asked for by name is refused, even with force=1", async () => {
  for (const q of [`problem=${FLAGGED}`, `problem=${FLAGGED}&force=1`, `problem=${FLAGGED}&exact=1`]) {
    const r = await ask(q);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "statement_under_review");
    assert.equal(r.body.lease, undefined);
  }
  assert.equal((await ask(`problem=${OK}`)).status, 200);
});

test("a flagged problem is never handed out at random", async () => {
  for (let i = 0; i < 30; i++) {
    const r = await ask("kind=open");
    assert.equal(r.status, 200);
    assert.equal(r.body.problem.id, OK);
  }
});

test("steps of a flagged problem are neither offered nor leased", async () => {
  const r = await ask(`problem=${STEP_F}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "statement_under_review");
  for (let i = 0; i < 20; i++) assert.equal((await ask("kind=step")).body.problem.id, STEP_OK);
});

test("a flagged problem already proved on main answers already_solved as before", async () => {
  state.solved = [{ problem_id: FLAGGED }];
  try {
    assert.equal((await ask(`problem=${FLAGGED}`)).body.error, "already_solved");
  } finally {
    state.solved = [];
  }
});

test("without a fresh list of open pull requests the desk hands out nothing (503, try again later)", async () => {
  for (const list of [null, { at: new Date(Date.now() - 3 * 3600_000).toISOString(), prs: [], queue: {} }]) {
    state.prList = list;
    try {
      const r = await ask(`problem=${OK}`);
      assert.equal(r.status, 503);
      assert.equal(r.body.error, "queue_state_unavailable");
      assert.equal(r.body.lease, undefined);
    } finally {
      state.prList = undefined;
    }
  }
  assert.equal((await ask(`problem=${OK}`)).status, 200);
});
