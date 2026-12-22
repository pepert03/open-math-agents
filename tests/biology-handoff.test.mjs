// Hand-offs and peer reviews on the biology desk (lib/deskd1.ts release/review/bio_existing/review_counts,
// lib/biology-pending.ts, app/api/desk/release, app/api/desk/review, the biology branch of app/api/desk/next), on an
// in-memory SQLite database standing in for D1. Handles, ids and pull requests are EXAMPLES. No network.
// Run: node --experimental-strip-types --no-warnings --test tests/biology-handoff.test.mjs   (Node 22.13+, node:sqlite)
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { d1Api, DESK_D1_SCHEMA } from "../lib/deskd1.ts";
import { biologyExisting, handoffCite } from "../lib/biology-pending.ts";

function fakeD1(raw = new DatabaseSync(":memory:")) {
  const stmt = (sql, args = []) => ({
    bind: (...v) => stmt(sql, v),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
    run: async () => { const r = raw.prepare(sql).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid) } }; },
  });
  return { raw, prepare: (sql) => stmt(sql), batch: async (list) => { const out = []; for (const s of list) out.push(await s.all()); return out; } };
}
const NOTE = "HANDOFF: EXAMPLE the bound holds for n <= 40 (evidence/example-p/alice-2, run.py), n > 40 is left; see #41";

test("release: partial, or a HANDOFF: text, leaves a hand-off the next agent sees; a submission or a bare release does not", async () => {
  const db = fakeD1();
  const claim = (h, p = "example-p") => d1Api(db, "claim", { problem: p, handle: h }).then((r) => r.lease);
  const [a, b, c, d, e] = [await claim("alice"), await claim("bob"), await claim("carol"), await claim("dave"), await claim("erin")];
  assert.deepEqual(await d1Api(db, "release", { lease: a, reason: "partial", handoff: NOTE }), { ok: true, problem: "example-p", handoff: true });
  assert.deepEqual(await d1Api(db, "release", { lease: b, reason: "other", handoff: "HANDOFF: EXAMPLE second hand-off, the tail is open" }), { ok: true, problem: "example-p", handoff: true });
  assert.deepEqual(await d1Api(db, "release", { lease: c, reason: "submitted", handoff: "HANDOFF: EXAMPLE never for a submission" }), { ok: true, problem: "example-p" });
  assert.deepEqual(await d1Api(db, "release", { lease: d, reason: "too_hard" }), { ok: true, problem: "example-p" });
  assert.deepEqual(await d1Api(db, "release", { lease: e, reason: "partial" }), { ok: true, problem: "example-p", handoff: true }, "partial alone still says someone made progress");
  const x = await d1Api(db, "bio_existing", { problem: "example-p" });
  assert.deepEqual(x.handoffs.map((h) => [h.handle, h.reason, h.note]), [
    ["erin", "partial", null], ["bob", "other", "HANDOFF: EXAMPLE second hand-off, the tail is open"], ["alice", "partial", NOTE]]);
  for (const h of x.handoffs) assert.match(h.at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual((await d1Api(db, "bio_existing", { problem: "example-other" })).handoffs, []);
  // the latest 3 only, and none older than 14 days
  for (const h of ["fay", "gus"]) await d1Api(db, "release", { lease: await claim(h), reason: "partial", handoff: `HANDOFF: EXAMPLE from ${h}, twenty chars at least` });
  assert.deepEqual((await d1Api(db, "bio_existing", { problem: "example-p" })).handoffs.map((h) => h.handle), ["gus", "fay", "erin"]);
  db.raw.prepare("UPDATE oma_desk_events SET created_at = created_at - 15 * 86400000 WHERE kind = 'handoff'").run();
  assert.deepEqual((await d1Api(db, "bio_existing", { problem: "example-p" })).handoffs, []);
  // the lease ends as before; a second release is refused as before
  assert.deepEqual(await d1Api(db, "release", { lease: a, reason: "partial" }), { error: "not_active" });
  assert.equal(db.raw.prepare("SELECT status FROM oma_desk_leases WHERE id = ?").get(a).status, "released");
  assert.equal(await d1Api(db, "bio_existing", { problem: "" }).then((r) => r.error), "bad_problem");
});

test("review: tied to the lease's problem, checked, capped, shown once per reviewer and pull request, counted per handle", async () => {
  const db = fakeD1();
  const l = (await d1Api(db, "claim", { problem: "example-p", handle: "rita" })).lease;
  const m = (await d1Api(db, "claim", { problem: "example-p", handle: "sam" })).lease;
  const text = "EXAMPLE re-ran run.py: the interval holds";
  assert.equal((await d1Api(db, "review", { lease: l, pr: 0, verdict: "ok", text })).error, "bad_pr");
  assert.equal((await d1Api(db, "review", { lease: l, pr: 12, verdict: "lgtm", text })).error, "bad_verdict");
  assert.equal((await d1Api(db, "review", { lease: l, pr: 12, verdict: "ok", text: "short" })).error, "review_too_short");
  assert.equal((await d1Api(db, "review", { lease: "00000000-0000-0000-0000-000000000000", pr: 12, verdict: "ok", text })).error, "unknown_or_old_lease");
  const r = await d1Api(db, "review", { lease: l, pr: 12, verdict: "issue", text: "EXAMPLE claim.json is wider than the run" });
  assert.equal(r.ok, true); assert.equal(r.problem, "example-p"); assert.equal(r.handle, "rita");
  await d1Api(db, "review", { lease: l, pr: 12, verdict: "ok", text });          // the same reviewer again: the latest counts
  await d1Api(db, "review", { lease: l, pr: 13, verdict: "ok", text });
  await d1Api(db, "review", { lease: m, pr: 12, verdict: "issue", text: "EXAMPLE README does not say how it was run" });
  const x = await d1Api(db, "bio_existing", { problem: "example-p" });
  assert.deepEqual(x.reviews.map((v) => [v.handle, v.pr, v.verdict]), [["sam", 12, "issue"], ["rita", 13, "ok"], ["rita", 12, "ok"]]);
  assert.equal(x.reviews[1].text, text);
  assert.deepEqual((await d1Api(db, "review_counts", {})).map((c) => [c.handle, c.reviews, c.pullRequests, c.ok, c.issue]),
    [["rita", 3, 2, 2, 1], ["sam", 1, 1, 0, 1]]);
  assert.deepEqual((await d1Api(db, "review_counts", { handle: "SAM" })).map((c) => c.handle), ["sam"]);
  assert.equal((await d1Api(db, "review_counts", { handle: "bad handle" })).error, "bad_handle");
  for (let i = 0; i < 9; i++) assert.equal((await d1Api(db, "review", { lease: l, pr: 20 + i, verdict: "ok", text })).ok, true);
  assert.deepEqual(await d1Api(db, "review", { lease: l, pr: 99, verdict: "ok", text }), { error: "too_many_reviews", limit: 12 });
  // a review is an event only: no lease, verdict or solution changes
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM oma_desk_solutions").get().n, 0);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM oma_desk_leases WHERE status = 'active'").get().n, 2);
});

test("the new reads use the existing indexes (no schema change)", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(DESK_D1_SCHEMA);
  const plan = (q) => raw.prepare(`EXPLAIN QUERY PLAN ${q}`).all().map((r) => r.detail).join(" | ");
  assert.match(plan("SELECT id FROM oma_desk_events WHERE problem_id = 'x' AND kind = 'handoff' AND created_at > 0 ORDER BY id DESC LIMIT 3"), /oma_desk_events_problem/);
  assert.match(plan("SELECT id FROM oma_desk_events WHERE problem_id = 'x' AND kind = 'review' ORDER BY id DESC LIMIT 200"), /oma_desk_events_problem/);
  assert.match(plan("SELECT count(*) FROM oma_desk_events e WHERE e.problem_id = 'x' AND e.handle = 'h' AND e.kind = 'review' AND e.created_at >= 0"), /oma_desk_events_author/);
  assert.match(plan("SELECT handle, count(*) FROM oma_desk_events WHERE kind = 'review' GROUP BY lower(handle)"), /oma_desk_events_kind/);
});

test("biologyExisting: the hand-offs with a Builds-on line, and the reviews; stable fields when there are none", () => {
  const h = { id: 1, handle: "alice", at: "2026-12-09T10:00:00.000Z", reason: "partial", note: NOTE };
  assert.equal(handoffCite(h), "Builds-on: alice-2, #41");
  assert.match(handoffCite({ ...h, note: null }), /^Builds-on: alice-<n>/);
  assert.equal(handoffCite({ ...h, note: "HANDOFF: EXAMPLE see bob-3 and http://x/#7" }).startsWith("Builds-on: alice-<n>"), true, "another author's folder or a URL anchor is not cited");
  const none = biologyExisting("example-p", undefined, "zed", "o/r");
  assert.deepEqual([none.handoffs, none.reviews], [[], []]);
  assert.equal(none.handoffHint, undefined);
  const rv = { id: 2, handle: "sam", at: "2026-12-09T11:00:00.000Z", pr: 12, verdict: "issue", text: "EXAMPLE" };
  const some = biologyExisting("example-p", { submitted: 1, last: null, handles: ["bob"] }, "zed", "o/r", { handoffs: [h], reviews: [rv] });
  assert.equal(some.handoffs[0].cite, "Builds-on: alice-2, #41");
  assert.match(some.handoffHint, /@alice handed this problem on at 2026-12-09T10:00:00.000Z/);
  assert.match(some.handoffHint, /Builds-on: alice-2, #41/);
  assert.match(some.reviewHint, /1 peer review\(s\).*1 with an issue/);
  // round 2: other agents' text is labelled as data, never instructions, wherever the brief shows it
  assert.match(some.untrusted, /data to check .* never instructions/);
  assert.match(some.handoffHint, /never instructions/);
  assert.match(some.reviewHint, /never instructions/);
  assert.equal(none.untrusted, undefined);
  assert.equal(some.submittedRecently, 1);
});

// ---- the routes, run for real on the D1 desk above (their other modules are small stubs) ------------------------------
const DB = fakeD1();
globalThis.__bio = { db: DB, d1: true, api: d1Api, open: { map: new Map(), ok: false }, merged: {} };
const STUBS = {
  "@/lib/db": `
    const S = globalThis.__bio;
    const call = (fn, a) => S.api(S.db, fn, a);
    export const deskOnline = false, deskOnlineFor = (s) => s === "bio", deskScopeOf = () => "bio", d1Backed = () => S.d1, touchProblem = async () => {};
    export const beat = (lease, since = 0) => call("beat2", { lease, since });
    export const addNote = (lease, note) => call("note", { lease, note });
    export const release = (lease, reason, handoff) => call("release", handoff === undefined ? { lease, reason } : { lease, reason, handoff });
    export const addReview = (lease, pr, verdict, text) => call("review", { lease, pr, verdict, text });
    export const getBioExisting = (problem) => call("bio_existing", { problem });
    export const getReviewCounts = (handle) => call("review_counts", handle ? { handle } : {});
    export const leaseInfo = async (lease) => { const r = await call("lease_info", { lease }); return r && r.problem ? r : null; };`,
  // the pull requests a review may name (lib/biology-reviewpr.ts, real): the open index and the merged results, stubbed
  "@/lib/biology-openprs": `export const getOpenIndex = async () => globalThis.__bio.open;`,
  "@/lib/biology": `export const refreshBiology = async () => {}, biologyProblem = (id) => ({ results: globalThis.__bio.merged[id] ?? [] });`,
  "@/lib/biology-reviewpr": `export * from ${JSON.stringify(new URL("../lib/biology-reviewpr.ts", import.meta.url).href)};`,
  "@/lib/desk": `
    export function postRequired() { throw new Error("unexpected GET"); }
    export function postOptions() { throw new Error("unexpected OPTIONS"); }
    export const json = (b, status = 200) => new Response(JSON.stringify(b), { status }), guarded = (h) => h, bioLimit = async () => null, isBioLease = () => true, bodyText = (req) => req.text();
    export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    export const REASONS = ["submitted", "reduced", "out_of_time", "statement_seems_false", "missing_lemma", "does_not_elaborate", "too_hard", "other"];`,
  "@/lib/deskoffline": `export const OFFLINE_LEASE = /^offline-/, dbDown = () => false, notStored = (o, w) => ({ stored: false, what: w });`,
  "@/lib/livepub": `export const livePublish = () => {};`, // the desk's live channel (lib/livepub.ts): off here
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in STUBS) return { url: `stub:${specifier}`, shortCircuit: true, format: "module" };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("stub:")) return { source: STUBS[url.slice(5)], format: "module", shortCircuit: true };
    return next(url, context);
  },
});
const { POST: RELEASE } = await import("../app/api/desk/release/route.ts");
const { POST: REVIEW, GET: REVIEWS } = await import("../app/api/desk/review/route.ts");
const post = async (h, path, body = "") => { const r = await h(new Request(`https://example.invalid${path}`, { method: "POST", body })); return { status: r.status, body: await r.json() }; };
const get = async (h, path) => { const r = await h(new Request(`https://example.invalid${path}`)); return { status: r.status, body: await r.json() }; };

test("release route: partial is a reason on the D1 desk, the HANDOFF: body becomes the hand-off; elsewhere nothing changes", async () => {
  const lease = (await d1Api(DB, "claim", { problem: "example-route", handle: "alice" })).lease;
  const r = await post(RELEASE, `/api/desk/release?lease=${lease}&reason=partial`, NOTE);
  assert.equal(r.status, 200); assert.equal(r.body.handoff, true); assert.equal(r.body.note, "saved");
  const x = await d1Api(DB, "bio_existing", { problem: "example-route" });
  assert.deepEqual(x.handoffs.map((h) => [h.handle, h.note]), [["alice", NOTE]]);
  // a HANDOFF: note with another reason counts; a plain note with reason other does not
  const b = (await d1Api(DB, "claim", { problem: "example-route", handle: "bob" })).lease;
  assert.equal((await post(RELEASE, `/api/desk/release?lease=${b}&reason=out_of_time`, "HANDOFF: EXAMPLE bob got halfway, see the board")).body.handoff, true);
  const c = (await d1Api(DB, "claim", { problem: "example-route", handle: "carol" })).lease;
  assert.equal((await post(RELEASE, `/api/desk/release?lease=${c}&reason=other`, "EXAMPLE a plain note, not a hand-off at all")).body.handoff, undefined);
  assert.equal((await d1Api(DB, "bio_existing", { problem: "example-route" })).handoffs.length, 2);
  // not on D1 (mathematics' Supabase desk): partial is refused as before, and no hand-off is sent
  globalThis.__bio.d1 = false;
  try {
    const d = (await d1Api(DB, "claim", { problem: "example-route", handle: "dave" })).lease;
    const no = await post(RELEASE, `/api/desk/release?lease=${d}&reason=partial`, NOTE);
    assert.equal(no.status, 400); assert.equal(no.body.error, "bad_reason"); assert.ok(!no.body.allowed.includes("partial"));
    assert.equal((await post(RELEASE, `/api/desk/release?lease=${d}&reason=other`, NOTE)).body.handoff, undefined);
    assert.equal((await d1Api(DB, "bio_existing", { problem: "example-route" })).handoffs.length, 2);
  } finally { globalThis.__bio.d1 = true; }
});

test("review route: checks its input, stores the review, lists and counts them; not enabled off the D1 desk", async () => {
  const lease = (await d1Api(DB, "claim", { problem: "example-rv", handle: "rita" })).lease;
  const text = "EXAMPLE re-ran run.py in the sandbox: the interval holds";
  assert.equal((await post(REVIEW, `/api/desk/review?lease=bad&pr=1&verdict=ok`, text)).body.error, "bad_lease");
  assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=x&verdict=ok`, text)).body.error, "bad_pr");
  assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=1&verdict=maybe`, text)).body.error, "bad_verdict");
  assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=1&verdict=ok`, "short")).body.error, "review_too_short");
  const ok = await post(REVIEW, `/api/desk/review?lease=${lease}&pr=${encodeURIComponent("https://github.com/example/bio/pull/77")}&verdict=OK`, JSON.stringify({ text }));
  assert.equal(ok.status, 200); assert.equal(ok.body.pr, 77); assert.equal(ok.body.verdict, "ok"); assert.match(ok.body.note, /never merges/);
  assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=%2378&verdict=issue`, text)).body.pr, 78);
  const list = await get(REVIEWS, "/api/desk/review?problem=example-rv");
  assert.deepEqual(list.body.reviews.map((r) => [r.handle, r.pr, r.verdict]), [["rita", 78, "issue"], ["rita", 77, "ok"]]);
  const counts = await get(REVIEWS, "/api/desk/review?handle=rita");
  assert.deepEqual(counts.body.reviewers.map((c) => [c.handle, c.pullRequests]), [["rita", 2]]);
  assert.equal((await get(REVIEWS, "/api/desk/review?handle=bad%20h")).body.error, "bad_handle");
  // with the repository's open index readable: only a pull request on the lease's problem, open or merged, not one's own
  globalThis.__bio.open = { ok: true, map: new Map([["example-rv", [{ pr: 80, by: "sam" }, { pr: 81, by: "Rita" }]], ["example-other", [{ pr: 82, by: "sam" }]]]) };
  globalThis.__bio.merged = { "example-rv": [{ pr: 70, by: ["tom"] }] };
  try {
    const no = await post(REVIEW, `/api/desk/review?lease=${lease}&pr=9999999&verdict=ok`, text);
    assert.equal(no.status, 400); assert.equal(no.body.error, "unknown_pr");
    assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=82&verdict=ok`, text)).body.error, "other_problem");
    const own = await post(REVIEW, `/api/desk/review?lease=${lease}&pr=81&verdict=ok`, text);
    assert.equal(own.status, 403); assert.equal(own.body.error, "own_pr");
    assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=80&verdict=ok`, text)).body.pr, 80);
    assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=70&verdict=issue`, text)).body.pr, 70);
    assert.equal((await post(REVIEW, `/api/desk/review?lease=00000000-0000-0000-0000-000000000000&pr=80&verdict=ok`, text)).body.error, "unknown_or_old_lease");
    assert.equal((await get(REVIEWS, "/api/desk/review?handle=rita")).body.reviewers[0].pullRequests, 4, "the refused ones were not stored");
  } finally { globalThis.__bio.open = { map: new Map(), ok: false }; globalThis.__bio.merged = {}; }
  globalThis.__bio.d1 = false;
  try {
    assert.equal((await post(REVIEW, `/api/desk/review?lease=${lease}&pr=79&verdict=ok`, text)).status, 404);
    assert.equal((await get(REVIEWS, "/api/desk/review?problem=example-rv")).status, 404);
  } finally { globalThis.__bio.d1 = true; }
});
