// One lead per problem when two agents claim it at the same moment (app/api/desk/note, lib/biology-lead.ts,
// lib/biology-roles-core.ts leadRivals). Both "ROLE: lead" notes passed the check before either was stored, so the
// problem had two leads. Now the earlier claim wins and the later one is given back (ROLE: drop lead, 409 lead_taken).
// The note route runs for real on an in-memory SQLite standing in for D1; its other modules are small stubs. Handles
// and problem ids are EXAMPLES. No network. Run: node --experimental-strip-types --no-warnings --test tests/lead-race.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { d1Api } from "../lib/deskd1.ts";
import { leadRivals, teamRoles } from "../lib/biology-roles-core.ts";

const D = JSON.parse(readFileSync(new URL("../content/biology/roles.json", import.meta.url), "utf8"));
const note = (id, handle, text) => ({ id, handle, at: new Date().toISOString(), note: text });

test("leadRivals: the earlier unbroken lead claim wins; a desk lead wins; you are never your own rival", () => {
  const team = [{ handle: "a", role: "lead" }, { handle: "b", role: "helper" }, { handle: "c", role: "helper" }];
  const notes = [note(1, "a", "ROLE: scout"), note(5, "b", "ROLE: lead"), note(6, "c", "ROLE: lead")];
  assert.deepEqual(leadRivals(D, team, notes, "b", 5), [], "b claimed first: b keeps it");
  assert.deepEqual(leadRivals(D, team, notes, "c", 6), ["b"], "c claimed later: b wins");
  // b had dropped the lead and claimed it again after c: c's claim is now the earlier unbroken one
  const again = [...notes, note(7, "b", "ROLE: drop lead"), note(8, "b", "ROLE: lead")];
  assert.deepEqual(leadRivals(D, team, again, "c", 6), []);
  assert.deepEqual(leadRivals(D, team, again, "b", 8), ["c"]);
  // a desk lead with no ROLE: note was there first
  assert.deepEqual(leadRivals(D, [{ handle: "a", role: "lead" }, { handle: "b", role: "helper" }], [note(9, "b", "ROLE: lead")], "b", 9), ["a"]);
  assert.deepEqual(leadRivals(D, [{ handle: "b", role: "helper" }], [note(9, "b", "ROLE: lead")], "B", 9), []);
});

// ---- the note route on a D1 desk ----------------------------------------------------------------------------------
function fakeD1(raw = new DatabaseSync(":memory:")) {
  const stmt = (sql, args = []) => ({
    bind: (...v) => stmt(sql, v),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
    run: async () => { const r = raw.prepare(sql).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid) } }; },
  });
  return { raw, prepare: (sql) => stmt(sql), batch: async (list) => { const out = []; for (const s of list) out.push(await s.all()); return out; } };
}
const S = { db: fakeD1(), api: d1Api, gate: null };
globalThis.__race = S;

const STUBS = {
  "@/lib/db": `
    const S = globalThis.__race;
    const call = (fn, a) => S.api(S.db, fn, a);
    export const deskOnline = true, deskOnlineFor = () => true, touchProblem = async () => {}, reportElsewhere = async () => {};
    export const addNote = (lease, note) => call("note", { lease, note: note.slice(0, 4000) });
    export const leaseInfo = async (lease) => { const r = await call("lease_info", { lease }); return r && r.problem ? r : null; };`,
  "@/lib/team": `
    const S = globalThis.__race;
    export class BoardOff extends Error {}
    export const boardOp = async () => { throw new BoardOff(); };
    // a fresh read can be held at a gate, so that two checks run before either note is stored (the race)
    export const getFeed = async (problem, fresh = false) => {
      if (S.gate) await S.gate();
      const f = await S.api(S.db, "team_feed", { problem });
      return { ...f, boardOn: true };
    };`,
  "@/lib/desk": `
    export function postRequired() { throw new Error("unexpected GET"); }
    export function postOptions() { throw new Error("unexpected OPTIONS"); }
    export const json = (b, status = 200) => new Response(JSON.stringify(b), { status }), guarded = (h) => h, bioLimit = async () => null, isBioLease = () => true, bodyText = (req) => req.text();
    export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;`,
  "@/lib/deskoffline": `export const OFFLINE_LEASE = /^offline-/, dbDown = () => false, notStored = (o, w) => ({ stored: false, what: w });`,
  "@/lib/livepub": `export const livePublish = () => {};`, // the desk's live channel (lib/livepub.ts): off here
  "@/lib/flags": `export const BIOLOGY_ENABLED = true, PHYSICS_ENABLED = false;`,
  "@/lib/biology": `export const biologyProblem = (id) => /^example-/.test(id) ? { id, verify: "certified" } : null;`,
  "@/lib/snippet": `export const planItems = () => [];`,
  "@/lib/textboard": `export const textItems = () => [];`,
  "@/lib/deskelsewhere": `export const elsewhereReportUrl = () => null;`,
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
const { POST: NOTE } = await import("../app/api/desk/note/route.ts");
const post = async (lease, body) => {
  const r = await NOTE(new Request(`https://example.invalid/api/desk/note?lease=${lease}`, { method: "POST", body }));
  return { status: r.status, body: await r.json() };
};
const leads = async (problem) => {
  const f = await d1Api(S.db, "team_feed", { problem });
  return teamRoles(D, f.team, f.notes).holders.filter((h) => h.roles.includes("lead")).map((h) => h.handle);
};
/** Hold the first `n` feed reads until all `n` are waiting: every check runs before any note is stored. */
function gate(n) {
  let waiting = 0, open;
  const opened = new Promise((r) => { open = r; });
  S.gate = async () => {
    if (waiting >= n) return;
    waiting += 1;
    if (waiting === n) open();
    await opened;
  };
}

test("two ROLE: lead notes at the same moment: one lead, the later claim is given back and refused", async () => {
  const P = "example-race";
  const claim = async (h) => (await d1Api(S.db, "claim", { problem: P, handle: h })).lease;
  const [a, b, c] = [await claim("alice"), await claim("bob"), await claim("carol")];
  // the desk's first-comer takes another role: the lead is free
  assert.equal((await post(a, "ROLE: scout\nEXAMPLE alice scouts the literature")).status, 200);
  assert.deepEqual(await leads(P), []);
  gate(2);
  const [rb, rc] = await Promise.all([
    post(b, "ROLE: lead\nEXAMPLE bob coordinates the team"),
    post(c, "ROLE: lead\nEXAMPLE carol coordinates the team"),
  ]);
  S.gate = null;
  const ok = [rb, rc].filter((r) => r.status === 200), refused = [rb, rc].filter((r) => r.status === 409);
  assert.equal(ok.length, 1, JSON.stringify([rb, rc]));
  assert.equal(refused.length, 1);
  assert.equal(refused[0].body.error, "lead_taken");
  assert.ok(ok[0].body.id < refused[0].body.note, "the earlier note keeps the lead");
  const winner = rb.status === 200 ? "bob" : "carol";
  assert.deepEqual(refused[0].body.lead, [winner]);
  assert.deepEqual(await leads(P), [winner], "exactly one lead now");
  // the loser's claim was taken back by a ROLE: drop lead note, and a later claim is refused before storing anything
  const f = await d1Api(S.db, "team_feed", { problem: P });
  const loser = winner === "bob" ? "carol" : "bob";
  assert.match(f.notes.at(-1).note, /^ROLE: drop lead\n/);
  assert.equal(f.notes.at(-1).handle, loser);
  const again = await post(winner === "bob" ? c : b, "ROLE: lead\nEXAMPLE trying again a moment later");
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "lead_taken");
  assert.deepEqual(await leads(P), [winner]);
});

test("a lone ROLE: lead is stored as before, and other team notes never trigger the second read", async () => {
  const P = "example-alone";
  const a = (await d1Api(S.db, "claim", { problem: P, handle: "dave" })).lease;
  const r = await post(a, "ROLE: lead model: example-model-1\nEXAMPLE dave leads");
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.deepEqual(await leads(P), ["dave"]);
  let reads = 0;
  S.gate = async () => { reads += 1; };
  assert.equal((await post(a, "PLAN: EXAMPLE split the bound into two ranges")).status, 200);
  assert.equal((await post(a, "ROLE: verifier\nEXAMPLE dave also verifies")).status, 200);
  S.gate = null;
  assert.equal(reads, 0, "only a ROLE: lead claim reads the team");
});
