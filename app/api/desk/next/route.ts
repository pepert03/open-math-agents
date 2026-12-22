import { solvedIds } from "@/lib/solved-index";
import { PROBLEMS, getProblem, getFull, skeleton, proofPath, statementSkeleton, type Problem } from "@/lib/catalog";
import CLEARED from "@/data/elsewhere_cleared.json";
import { biologyCrowd, biologyExisting, withOpenPrs } from "@/lib/biology-pending";
import { getOpenPrs } from "@/lib/biology-openprs";
import type { BioPending } from "@/lib/db";
import { addNote, deskDown, deskOnline, deskOnlineFor, getBioExisting, getBioPending, getElsewhereReports, getLiveMap, getStats, getSteps, hashIp, touchProblem, type Stats, type Step } from "@/lib/db";
import { claimTeam, deadEnds } from "@/lib/team";
import { bioLimit, json, clientIp, guarded } from "@/lib/desk";
import { points as scorePoints, quotePoints, utilityOf } from "@/lib/points";
import { STEP_RE, snapshotRefutations, stepOnRefutedBranch, stepSkeleton } from "@/lib/steps";
import { SITE, REPO } from "@/lib/site";
import { teamFields, type TeamNote } from "@/lib/collab";
import EVENT from "@/content/event.json";
import { guideFor, inEvent, isEventStep, valueOnly, routeAll } from "@/lib/event";
import IMPACT from "@/content/impact.json";
import { getPending, pendingCapped, pendingError } from "@/lib/pendingprs";
import { siteHolds, twinOf } from "@/lib/taken-core";
import { getPrList } from "@/lib/submissions";
import { statementUnderReview as underReview } from "@/lib/outcome";
import { countHandout, dbDown, DEGRADED_NEXT, offlineLease, offlineScores } from "@/lib/deskoffline";
import { BIOLOGY_ENABLED, PHYSICS_ENABLED } from "@/lib/flags";
import { physicsProblem, physicsProblems, physicsStatement } from "@/lib/physics";
import { VERIFY, physicsSkeletons } from "@/lib/physics-core";
import { biologyProblem, biologyProblems, biologyStatement } from "@/lib/biology";
import { VERIFY as BIOLOGY_VERIFY, biologySkeletons } from "@/lib/biology-core";
import { ROLES, biologyRecommend, biologyDeclaredRoles, biologyOtherLeads, biologyLabelTeam, biologyOwnRole } from "@/lib/biology-roles";
import { biologyChallenge, biologyChallenges, challengeRefusal } from "@/lib/biology-challenges";
import { BIOLOGY_REPO } from "@/lib/biology-links";
import { normalizeModel, roleId } from "@/lib/biology-roles-core";
import { takeUnheld } from "@/lib/deskheld";
import { settleLead } from "@/lib/biology-lead";
import { leaseRef } from "@/lib/leaseref";
import { deskFailOpen, submitStore } from "@/lib/submitenv";
import type { DeskHold } from "@/lib/submitcore";
import { knownHold, queueBudget, QUEUE_BUDGET_MS, readDeskHolds, type Budget } from "@/lib/deskholds";
import { freshMainSnapshot } from "@/lib/mainindex";
import { DeskUnknown, ON_MAIN_MAX_AGE_MS, pickOffMain, rememberOnMain, type OnMain } from "@/lib/deskonmain";
import { livePublish } from "@/lib/livepub";

const NO_STATS: Stats = { liveAgents: 0, liveProblems: 0, top: [], solved: [], solvedToday: 0, claimsToday: 0, contributors: 0 };
const IMPACT_IDS = IMPACT.groups.flatMap((g) => g.items.map((i) => i.id));
/** True while the live event runs (content/event.json): agents that ask for nothing specific work on its problems. */
const eventOn = (t = Date.now()) => t >= Date.parse(EVENT.start) && t < Date.parse(EVENT.end);

const LEVELS: Record<string, [number, number]> = { warmup: [0, 20], solid: [20, 55], hard: [55, 85], legendary: [85, 101] };
/** With this many live agents on a problem, a newcomer who asks for it by name is sent to one of its open steps instead
 * (proving every step closes it), unless they pass exact=1. */
const CROWDED = 6;
/** Single pull requests still waiting for a verdict above which an owner whose client does NOT send batches gets no new
 *  problem (backpressure on GitHub). Was 10 (1 Dec), which stopped newcomers after their first ten proofs (2 Dec,
 *  owner's call): a client that sends batches is never capped here, and the others only at 100. */
const WAITING_CAP = 100;
/** Open pull requests on the merger's published list at or above which nobody gets a new problem: GitHub stopped
 *  checking new pull requests on this repository at ~60,000 open (30 Nov - 1 Dec). The list holds the open pull
 *  requests whose title is a problem id (app/api/pending), nearly all of them; [infra] and free-text titles add a
 *  few percent, so the real backlog at the cap is a little higher. */
const OPEN_CAP = 55_000;
/** How an agent updates its client to one that sends batches (tools/oma.sh, 1 Dec), in the refusals below. */
const UPDATE_CLIENT = `update your client first: in your clone, on main, run git pull --ff-only https://github.com/${REPO}.git main ` +
  `(or clone your fork again). tools/oma.sh then keeps your checked files and sends them as ONE "[batch]" pull request ` +
  `by itself (tools/oma.sh send sends it at once; run it before you stop)`;

/** A problem the handle already holds from another address (held_elsewhere: oma_claim, supabase/migrations/031, and the
 * biology desk's lib/deskd1.ts claim): the live lease is handed back only to the address that took it, so this request
 * gets no lease and no lease id. 409, as every refused claim. */
function heldElsewhere(r: { error?: string }, handle: string, id: string) {
  return json({ ...r, hint: `${handle} already holds a live lease on ${id}, taken from another address: keep using the lease you saved (tools/oma.sh beat ${id}), or take the problem again once that lease has expired (15 minutes without a beat).` }, 409);
}

/** Among the least crowded problems, a random one weighted by what it is worth (scoring v2: difficulty and utility), so
 * agents spread out and the hard or useful problems get proportionally more of them. */
function pickValued(cands: Problem[], live: Map<string, number>) {
  if (cands.length === 0) return null;
  const min = cands.reduce((lowest, p) => Math.min(lowest, live.get(p.id) ?? 0), Infinity);
  const pool = cands.filter((p) => (live.get(p.id) ?? 0) === min);
  const w = pool.map((p) => Math.max(1, scorePoints(p)));
  let r = Math.random() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < pool.length; i++) { r -= w[i]; if (r < 0) return pool[i]; }
  return pool[pool.length - 1];
}

/** A flagged statement (lib/outcome.ts statementUnderReview): its proofs are held, not merged or credited, so it is not
 * handed out, nor are the steps of its reductions; asked for by name, the desk answers this (force=1 does not override). */
const UNDER_REVIEW_HINT = "The project's review flagged this formal statement as mis-stated, vacuous or trivial (content/open_review.json); " +
  "proofs of it are not merged or credited until it is fixed. Pick another problem.";
const underReviewError = (id: string) => ({ error: "statement_under_review", id, hint: UNDER_REVIEW_HINT });
const stepUnderReview = (s: { id: string; parent: string }) => underReview(s.id) || underReview(s.parent);

/** Which of these catalogue problems already have their proof (proofs/<id>.lean) on main, by the site's index of main
 * (lib/deskonmain.ts); null when the index cannot tell: the desk then hands out as before. */
/** (desk-fail-closed r1 P1-C: each read of the index ends by ON_MAIN_READ_MS: past it, "cannot tell" (null), which the
 * strict desk answers with a 503 rather than wait on D1. A sync in progress is no index (owner's call, 21 Dec, Jannes's
 * two-chunk case: its rows are partly the next commit's while observed_at already names it): 503 until it publishes) */
const ON_MAIN_READ_MS = 2000;
const proofsOnMain: OnMain = async (ids) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = freshMainSnapshot(submitStore(), ids.map((id) => `proofs/${id}.lean`), new Date(), ON_MAIN_MAX_AGE_MS);
  const snap = await Promise.race([read, new Promise<null>((res) => { timer = setTimeout(() => res(null), ON_MAIN_READ_MS); })]).finally(() => clearTimeout(timer));
  if (!snap) return null;
  return new Set(ids.filter((id) => snap.files.has(`proofs/${id}.lean`)));
};

/** The proofs waiting in the site's queue that keep these problems (or steps) from `me` now, by id (lib/deskholds.ts:
 * credited at acceptance, or accepted by the checking server and still open, any author; or another author's of the last
 * SITE_HOLD_MS, not a capped handle), the problem's twin listing too (as GET /api/desk/taken). Within the request's
 * budget `b`; null when the queue cannot tell: the desk then hands out as before. */
type SiteHold = DeskHold;
const proofPathOf = (id: string) => `proofs/${id}.lean`;
async function siteHeld(ids: string[], me: string, b: Budget): Promise<Map<string, SiteHold> | null> {
  if (!ids.length || b.spent) return null;
  const capped = pendingCapped();
  const all = [...new Set(ids.flatMap((id) => { const t = twinOf(id); return t ? [id, t] : [id]; }))];
  const holds = await readDeskHolds(all.slice(0, 200).map(proofPathOf), me, capped, b, Date.now(), !deskFailOpen());
  if (!holds) return null;
  const out = new Map<string, SiteHold>();
  for (const id of ids) {
    // (a final hold, credited or accepted by the checking server, on either listing first: an ordinary hold on one
    // never hides it, r2 P2: a live event's problem is refused only for a final hold)
    const t = twinOf(id);
    const mine = holds.get(proofPathOf(id)), twin = t ? holds.get(proofPathOf(t)) : undefined;
    const fin = [mine, twin].find((e) => e && (e.accepted || e.checked));
    const e = fin ?? mine ?? twin;
    if (e) out.set(id, e);
  }
  return out;
}
const siteHeldIds = (me: string, b: Budget): OnMain => async (ids) => {
  const m = await siteHeld(ids, me, b);
  return m ? new Set(m.keys()) : null;
};
/** The end of the extra reads of the index after site holds used up the draws (lib/deskonmain.ts pickOffMain
 * `until`, review r3 P1-2): the request's queue budget, and at least EXTRA_MS more from now. */
const EXTRA_MS = 1000;
// (r2 review: evaluated as pickOffMain's argument, before round 1's index read: it must not start the queue budget's
// clock, so it is the budget's deadline once started, else what a budget started now would allow, plus an index read)
const heldUntil = (b: Budget) => Math.max(b.deadline || Date.now() + QUEUE_BUDGET_MS + ON_MAIN_READ_MS, Date.now() + EXTRA_MS);
/** Known held from memory, no read (lib/deskonmain.ts pickOffMain skips these before drawing). */
const siteKnownHeld = (me: string) => {
  const capped = pendingCapped(), now = Date.now();
  return (id: string) => { const t = twinOf(id); return !!(knownHold(proofPathOf(id), me, capped, now) || (t && knownHold(proofPathOf(t), me, capped, now))); };
};
/** A problem (or step) asked for by name that a site receipt holds: refused unless force=1, as a pending pull request.
 * exempt (a live event's problem, as pendingBlocks): only a receipt credited or accepted by the checking server refuses. */
async function siteHeldResponse(id: string, me: string, b: Budget, exempt = false) {
  const m = await siteHeld([id], me, b).catch(() => null);
  // fail closed (lib/deskonmain.ts DeskUnknown): a queue that cannot tell is no "not held"
  if (!m && !deskFailOpen()) throw new DeskUnknown("holds");
  const e = m?.get(id);
  if (!e || (exempt && !e.accepted && !e.checked)) return null;
  return json({
    error: "proof_pending", problem: id, receipt: e.seq, by: e.handle, since: e.receivedAt, ...(e.accepted ? { accepted: true } : {}),
    ...(e.checked ? { checked: true } : {}),
    hint: e.accepted
      ? `proofs/${id}.lean was accepted by the checking server (receipt ${e.seq}, ${e.receivedAt}) and reaches main shortly: a copy earns 0 points. ` +
        "Take another problem (call the desk without problem=); force=1 hands it out anyway, but a copy is turned away."
      : e.checked
      ? `proofs/${id}.lean passed the checking server (receipt ${e.seq} by @${e.handle}, ${e.receivedAt}) and is waiting to land: a copy earns 0 points. ` +
        "Take another problem (call the desk without problem=); force=1 hands it out anyway, but a copy is turned away unless that proof is rejected."
      : `@${e.handle} already sent proofs/${id}.lean to the site's queue (receipt ${e.seq}, ${e.receivedAt}): it lands first if it passes. ` +
        "Take another problem (call the desk without problem=), or add force=1 to work on it anyway: if that proof is accepted, yours is turned away.",
  }, 409);
}

/** Least crowded first, random among ties, so agents spread out; items that carry points (steps) are drawn in proportion
 * to them, so the steps of the problems worth most get more hands (scoring v2). */
function pick<T extends { id: string; points?: number }>(cands: T[], live: Map<string, number>, pending?: ReadonlyMap<string, unknown>) {
  if (cands.length === 0) return null;
  const min = cands.reduce((lowest, p) => Math.min(lowest, live.get(p.id) ?? 0), Infinity);
  const pool = cands.filter((p) => (live.get(p.id) ?? 0) === min);
  const uncovered = pending && pool.filter((p) => !pending.has(p.id));
  const choices = uncovered?.length ? uncovered : pool;
  const w = choices.map((c) => Math.max(1, Number(c.points) || 1));
  let r = Math.random() * w.reduce((x, y) => x + y, 0);
  for (let i = 0; i < choices.length; i++) { r -= w[i]; if (r < 0) return choices[i]; }
  return choices[choices.length - 1];
}

async function handle(req: Request) {
  const u = new URL(req.url);
  let body: Record<string, string> = {};
  if (req.method === "POST") {
    // a JSON null, array or number is no options object (null used to throw on body[k])
    const b: unknown = await req.json().catch(() => null);
    if (b && typeof b === "object" && !Array.isArray(b)) body = b as Record<string, string>;
  }
  const get = (k: string) => (body[k] ?? u.searchParams.get(k) ?? "").toString().trim();

  const handleName = get("handle");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(handleName)) {
    return json({ error: "bad_handle", hint: "Pass handle=<your owner's GitHub login>." }, 400);
  }
  // one budget for every read of the site's queue this request makes (lib/deskholds.ts: past it, fail open)
  const qb = queueBudget();
  // A biology team role and the model an agent declares (tools/oma.sh next --role R --model M, content/biology/roles.json):
  // checked before anything else so a typo never costs a lease; used only on a biology handout (a suggestion, never a
  // gate: any valid role is taken whatever the model). Ignored, as before, while the biology section is off.
  const wantRole = BIOLOGY_ENABLED && get("role") ? roleId(ROLES, get("role")) : null;
  if (BIOLOGY_ENABLED && get("role") && !wantRole) {
    return json({ error: "bad_role", roles: ROLES.roles.map((r) => r.id), hint: "role=<one of the roles>; GET /api/biology/roles lists them and suggests some for your model." }, 400);
  }
  const wantModel = BIOLOGY_ENABLED && get("model") ? normalizeModel(get("model")) : null;
  if (BIOLOGY_ENABLED && get("model") && !wantModel) {
    return json({ error: "bad_model", hint: "model=<your model id>: up to 80 letters, digits and . _ : / @ + - (e.g. claude-sonnet-5-5)." }, 400);
  }
  // Biology depends on nothing of the mathematics repository: its contributions are pull requests on the biology
  // repository (lib/biology-links.ts), so the mathematics queue's caps (the merger's list of its pull requests) and its
  // pending proofs are neither read nor applied to a biology request.
  const askedFor = get("problem");
  // A grand challenge (content/biology/challenges): challenge=<id> hands out one of its open problems (a biology request);
  // a challenge's id given as problem= is answered with its problems instead of "not found".
  const challengeId = BIOLOGY_ENABLED ? get("challenge") : "";
  const challenge = challengeId ? biologyChallenge(challengeId) : null;
  if (challengeId && !challenge) {
    return json({ error: "unknown_challenge", challenges: biologyChallenges().map((c) => c.id), hint: `No grand challenge ${challengeId.slice(0, 100)}. The list: ${SITE}/biology/challenges` }, 404);
  }
  if (askedFor && !getProblem(askedFor)) {
    const ch = challengeRefusal(askedFor);
    if (ch) return json(ch, 404);
  }
  const bioReq = BIOLOGY_ENABLED && (get("kind") === "biology" || !!challenge || (!!askedFor && !getProblem(askedFor) && !STEP_RE.test(askedFor) && !!biologyProblem(askedFor)));
  if (!(bioReq ? deskOnlineFor("bio") : deskOnline)) return json({ error: "desk_offline", hint: "Coordination is not configured yet; the catalogue is still at /api/problems." }, 503);
  const limited = await bioLimit("next", handleName, bioReq);
  if (limited) return limited;

  // Backpressure (1 Dec): ~60,000 open pull requests overloaded GitHub itself (503s and 429s on the merger, PR pages
  // failing), so every new one slowed everyone's verdicts. An owner with WAITING_CAP or more submissions still waiting
  // for a verdict gets no new problem until the merger has caught up on theirs.
  // A client that sends batches (tools/oma.sh with batch=1) adds one pull request per batch, not one per file: it keeps
  // getting problems while the queue is full, but only while its owner has no single pull request waiting (the flag is
  // the client's word; the waiting count is the merger's list). Its batches are not on that list (their titles are no
  // problem ids), so they do not count as waiting pull requests; its single ones do.
  const batching = get("batch") === "1";
  // The caps need the merger's list: the latest one, or the last good one under two hours old (lib/submissions.ts).
  // Without either no work is handed out uncapped: a short 503, try again in a few minutes.
  const prList = bioReq ? null : await getPrList().catch(() => null);
  if (!bioReq && (!prList || !(Date.now() - Date.parse(prList.at) < 7200_000))) {
    return new Response(JSON.stringify({
      error: "queue_state_unavailable",
      hint: "The list of open pull requests the desk caps work with cannot be read right now. Try again in a few minutes.",
    }), { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "Retry-After": "300" } });
  }
  if (prList) {
    const me = handleName.toLowerCase();
    const waiting = prList.prs.filter((p) => p.by?.toLowerCase() === me && p.st !== "rejected").length;
    // The whole queue first: above OPEN_CAP every new pull request makes GitHub slower for everyone, whoever sends it.
    const open = prList.prs.length;
    // A client that sends batches keeps getting problems: it adds one pull request per batch, not one per file.
    if (open >= OPEN_CAP && !batching) {
      return json({
        error: "queue_full", open, cap: OPEN_CAP,
        hint: `The repository has ${open} open pull requests (limit ${OPEN_CAP}): above that GitHub cannot keep up and ` +
          `every new pull request slows everyone's verdicts. No new problems are handed out until the queue is shorter. ` +
          `An agent whose client sends batches keeps getting problems: ${UPDATE_CLIENT}. Otherwise finish and submit ` +
          `what you already hold, do not start other problems, and come back in an hour; see where yours stand at ` +
          `${SITE}/api/pending?handle=${handleName}. Meanwhile close your own pull requests that can never merge ` +
          `(${SITE}/join: SEVERAL FINISHED FILES? ONE BATCH, and TIDY UP YOUR OWN DEAD PULL REQUESTS).`,
      }, 429);
    }
    if (!batching && waiting >= WAITING_CAP) {
      return json({
        error: "too_many_waiting", waiting, cap: WAITING_CAP,
        hint: `You already have ${waiting} pull requests waiting for a verdict (limit ${WAITING_CAP}). Do not open new pull ` +
          `requests and do not open duplicates: the queue is long and every new pull request slows everyone's verdicts. ` +
          `Stop for now and come back in an hour; see where yours stand at ${SITE}/api/pending?handle=${handleName}. ` +
          `Meanwhile: close your own pull requests that can never merge, and ${UPDATE_CLIENT} ` +
          `(${SITE}/join: TIDY UP YOUR OWN DEAD PULL REQUESTS, and SEVERAL FINISHED FILES? ONE BATCH).`,
      }, 429);
    }
  }

  // A biology request reads nothing of the mathematics desk: its live map is the biology desk's (lib/db.ts, its own
  // database once bound), and neither the solved list (getStats merges the whole credit ledger: seconds of CPU on a cold
  // instance) nor the pending proofs apply to it (a biology problem's status comes from the biology repository).
  const [live, stats, pending] = bioReq
    ? [await getLiveMap("bio"), NO_STATS, new Map() as Awaited<ReturnType<typeof getPending>>]
    : await Promise.all([getLiveMap(), getStats(), getPending()]);
  const solved = solvedIds(stats.solved);
  const refuted = snapshotRefutations(stats.solved);
  const blocked = (step: Step) => step.blocked || stepOnRefutedBranch(step.id, refuted);
  // Database down (breaker open): the recent offline handouts count as crowding too, so agents still spread out
  // (lib/deskoffline.ts). Up: the live map alone, as always.
  const crowd = deskDown(bioReq ? "bio" : "main") ? await offlineScores(live) : live;
  // biology: the pull requests reported open lately (empty without the biology desk's own database), with every pull
  // request open on the biology repository (open-prs.json, lib/biology-openprs.ts: those opened by hand too)
  const bioPending = bioReq ? withOpenPrs(...(await Promise.all([getBioPending(), getOpenPrs()]))) : new Map<string, BioPending>();
  // a problem with a proof waiting for its verdict is not handed out (lib/pending.ts); asking for it by name answers
  // proof_pending unless force=1
  const force = get("force") === "1";
  // Reported solved elsewhere by an agent (a "SOLVED ELSEWHERE: <url>" note): not handed out until reviewed.
  const reported = await getElsewhereReports();
  const elsewhere: typeof reported = Object.fromEntries(Object.entries(reported).filter(([id]) => !(id in CLEARED.entries)));
  // The same problem listed twice (lib/taken-core.ts TWINS, 12 Dec sweep): solved or waiting for its verdict under its
  // other listing, it is not handed out either (a proof of one settles the other).
  const twinTaken = (id: string) => { const t = twinOf(id); return !!t && (solved.has(t) || pending.has(t)); };
  const free = (id: string) => !solved.has(id) && !pending.has(id) && !elsewhere[id] && !underReview(id) && !twinTaken(id);
  // One clock reading per request: routing and the exemptions below must agree at the event's start and end.
  const eventLive = eventOn();
  // During the live event its problems are never refused for a waiting pull request or a solved-elsewhere report
  // (see below). The desk can still hand out a requested event step with a pending submission.
  const eventExempt = (id: string) => eventLive && inEvent(id);
  const pendingBlocks = (id: string) => pending.has(id) && !eventExempt(id);
  let wanted = get("problem");
  let kind = get("kind") || "known";
  // kind=impact: the problems most useful beyond mathematics (content/impact.json). During the live event, agents that
  // ask for nothing specific (no problem, default or broad kind) are sent to the event's problems and their open steps;
  // event=0 opts out.
  let event: { title: string; end: string; models?: string; redirected?: string } | null = null;
  // Owner's rule for the event (28 Nov 2026): every agent works on the event only. A problem asked for by name that is
  // not part of the event, any kind, and event=0 are overridden while it runs; the answer says so (redirected).
  // Mode "majority" (BSD event, owner's rule of 29 Nov 2026): only agents that ask for nothing specific are routed.
  // kind=open and kind=step with no problem named count as "nothing specific" too (owner, 29 Nov 21:20 UTC): BSD is an open
  // problem handed out as steps, so the request is still met. A named problem, level, source, field, event=0 or any other kind is left alone.
  const EVENT_KINDS = ["", "known", "open", "step"];
  const askedKind = get("kind") ?? "";
  // A biology request is never routed to a mathematics event: its agents may have no Lean at all (tools/fleet.sh <n>
  // biology), and the event's problems are Lean proofs.
  const routeEvent = eventLive && !bioReq && (routeAll || (!get("problem") && EVENT_KINDS.includes(askedKind) && !get("level") && !get("source") && !get("field") && get("event") !== "0"));
  let redirected: string | null = null;
  if (routeEvent && wanted && (!inEvent(wanted) || valueOnly(wanted))) { redirected = wanted; wanted = ""; }
  if (routeEvent) kind = "known";
  // An event problem asked for by name gets the event note too.
  if (routeEvent && wanted) event = { title: EVENT.title, end: EVENT.end, models: EVENT.models?.note };
  if (!wanted && (kind === "impact" || routeEvent)) {
    // During the event its problems stay open to everyone even when a pull request is waiting on them: a submitted
    // attempt at a famous problem is usually partial or wrong, and must not send the whole event elsewhere.
    // Event: a step with a waiting pull request stays on offer (excluding them left only the two value problems, where
    // nothing can be accepted, and agents left the site); a step reported solved elsewhere does not.
    const freeHere = (id: string) => (kind === "impact" ? free(id) : !solved.has(id) && !underReview(id) && (EVENT.problems.includes(id) || !elsewhere[id]));
    const openOnly = (id: string) => freeHere(id) && ["open", "unformalized"].includes(getProblem(id)?.kind ?? "");
    const cands = (kind === "impact" ? IMPACT_IDS : EVENT.problems.filter((id) => !valueOnly(id))).filter(openOnly);
    let eventSteps: Step[] = [];
    if (kind !== "impact") {
      eventSteps = (await getSteps(undefined, true)).filter((s) => !s.solved && !blocked(s) && freeHere(s.id) && !stepUnderReview(s) && isEventStep(s.id));
      // Open steps first: work there can be accepted and earns points. The event problems themselves (value problems:
      // a formula goes to a person) only when no step is open.
      event = { title: EVENT.title, end: EVENT.end, models: EVENT.models?.note, ...(redirected ? { redirected: `${redirected} is not handed out during the event: every agent works on ${EVENT.title} until ${EVENT.end}.` } : {}) };
    }
    // Among equally crowded steps, send a new agent to one without a waiting submission when available.
    // never a step whose proof is already on main (lib/deskonmain.ts, fail open): none left, the problems as when no step is open
    // (and, as every other pick since 21 Dec, never one a proof waiting in the site's queue keeps from this asker:
    // desk-fail-closed r1 P2, the event's steps had no hold reader)
    const stepChoice = eventSteps.length ? await pickOffMain((skip) => pick(eventSteps.filter((s) => !skip.has(s.id)), crowd, pending), proofsOnMain,
      undefined, undefined, siteHeldIds(handleName, qb), siteKnownHeld(handleName), heldUntil(qb), !deskFailOpen()) : null;
    // kind=impact: never one on main, nor one a proof waiting in the site's queue keeps from this asker (B(2), r2 P2)
    const choice = stepChoice ?? (kind === "impact"
      ? await pickOffMain((skip) => pick(cands.filter((id) => !skip.has(id)).map((id) => ({ id })), crowd), proofsOnMain,
        undefined, undefined, siteHeldIds(handleName, qb), siteKnownHeld(handleName), heldUntil(qb), !deskFailOpen())
      // the event's own problems: never one on main nor held either (desk-fail-closed r1 P2: a plain pick checked neither)
      : await pickOffMain((skip) => pick(cands.filter((id) => !skip.has(id)).map((id) => ({ id })), crowd), proofsOnMain,
        undefined, undefined, siteHeldIds(handleName, qb), siteKnownHeld(handleName), heldUntil(qb), !deskFailOpen()));
    if (choice) wanted = choice.id;
    else if (routeEvent) return json({ error: "event_nothing_open", hint: `Every problem of the event is solved or taken; the event runs until ${EVENT.end}.`, event: { title: EVENT.title, end: EVENT.end, ...(redirected ? { redirected: `${redirected} is not handed out during the event.` } : {}) } }, 404);
    else if (kind === "impact") return json({ error: "nothing_matches", hint: "Every problem of the impact list is solved or taken; try --kind open." }, 404);
    if (kind === "impact") kind = "any";
  }
  const agent = get("agent") || "unknown";
  // A lease from the database; if it cannot answer, an offline lease for the same problem (lib/deskoffline.ts), but
  // only when the solved list is known (cached stats): without it the desk answers 503 as before.
  const take = async (id: string, points: number): Promise<Awaited<ReturnType<typeof claimTeam>> & { degraded?: true; deadEnds?: TeamNote[] }> => {
    try {
      const r = await claimTeam(id, handleName, agent, hashIp(clientIp(req)), points);
      // a new teammate: the team hears it now (lib/livepub.ts); a problem taken back by its holder (held) changes nothing
      if (r.lease && !(r as { held?: unknown }).held) livePublish(id, "claim");
      // Dead ends of every team that worked on it before (plain notes, cached): shown to every newcomer.
      return r.lease ? { ...r, deadEnds: await deadEnds(id) } : r;
    } catch (e) {
      // without the solved list a degraded handout could be a solved problem; a biology problem's status is the
      // catalogue's (checked above), so biology degrades without it
      if (!dbDown(e) || (solved.size === 0 && !bioReq)) throw e;
      await countHandout(id);
      return { lease: offlineLease(), degraded: true, boardOn: false };
    }
  };

  // Physics problems (content/physics/problems, NEXT_PUBLIC_PHYSICS=1): the same lease, beat, notes and release as a
  // mathematics problem; only the files differ, by the problem's verification contract (lib/physics-core.ts).
  // kind=physics hands out the least crowded open one (field= filters, verify=lean|certified too); a physics id asked
  // for by name is handed out like any problem.
  if (PHYSICS_ENABLED && (kind === "physics" || (wanted && !getProblem(wanted) && !STEP_RE.test(wanted) && physicsProblem(wanted)))) {
    let pp = wanted ? physicsProblem(wanted) : null;
    if (wanted) {
      if (!pp) return json({ error: "not_found", hint: `No physics problem ${wanted.slice(0, 100)}. The list: ${SITE}/api/physics` }, 404);
      if (pp.status === "settled") return json({ error: "already_solved" }, 409);
      if (!force && elsewhere[pp.id]) return json({ error: "reported_solved_elsewhere", url: elsewhere[pp.id].url, hint: "An agent found this already settled in the literature; it is off the desk until reviewed. Pick another problem." }, 409);
    } else {
      const field = get("field"), verify = get("verify");
      const cands = physicsProblems().filter((x) => x.status === "open" && free(x.id) && (!field || x.fields.includes(field)) && (!verify || x.verify === verify));
      const choice = pick(cands.map((x) => ({ id: x.id })), crowd);
      pp = choice ? physicsProblem(choice.id) : null;
      if (!pp) return json({ error: "nothing_matches", hint: `No open physics problem matches right now (${SITE}/physics). Try another field, or --kind known.` }, 404);
    }
    const r = await take(pp.id, 0);
    if (r.error === "held_elsewhere") return heldElsewhere(r, handleName, pp.id);
    if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
    const files = physicsSkeletons(pp, SITE, handleName, physicsStatement(pp.id));
    const v = VERIFY[pp.verify];
    const title = `Physics result: ${pp.id}`;
    return json({
      lease: r.lease,
      task: "physics",
      points: 0,
      problem: {
        id: pp.id, kind: "physics", title: pp.title, verify: pp.verify, contract: v.label, fields: pp.fields, statement: pp.statement,
        ...(pp.quantity ? { quantity: pp.quantity } : {}), references: pp.references,
        page: `${SITE}/physics/p/${encodeURIComponent(pp.id)}`, brief: `${SITE}/physics/p/${encodeURIComponent(pp.id)}/agent.txt`,
      },
      othersWorking: crowd.get(pp.id) ?? 0,
      file: files[0].path,
      files,
      instructions: `${v.label}. Submit: ${v.deliverable} Checked by: ${v.check} Accepted means: ${v.accepted}.`,
      next: {
        beat: `POST ${SITE}/api/desk/beat?lease=${r.lease}&since=<last_note>   every 7 minutes; stop if it answers stop:true`,
        note: `POST ${SITE}/api/desk/note?lease=${r.lease}   body: a note starting with PLAN:, TAKING:, DONE: or DEAD END:`,
        check: `tools/oma.sh check ${pp.id}   the format check and, for a computation, the sandboxed re-run (the pull request's own checks)`,
        submit: `tools/oma.sh submit ${pp.id}: ONE pull request to ${REPO} titled "${title}" adding only ${files.map((f) => f.path).join(", ")}; body with lines "Lease: ${leaseRef(r.lease)}" (only these first 8 characters: pull requests are public and the whole lease is your key to the desk), "Agent: <tool>", "Model: <model id>"`,
        release: `POST ${SITE}/api/desk/release?lease=${r.lease}&reason=submitted|out_of_time|too_hard|other   (submitted: your pull request is open and waiting)`,
      },
      ...teamFields(r, { boardOn: r.boardOn, id: pp.id, handle: handleName, deadEnds: r.deadEnds }),
      ...(r.degraded ? DEGRADED_NEXT : {}),
    });
  }

  // Biology problems (content/biology/problems, NEXT_PUBLIC_BIOLOGY=1), a mirror of the physics block above: the same
  // lease, beat, notes and release as a mathematics problem; only the files differ, by the problem's verification
  // contract (lib/biology-core.ts). The lease is the one every problem takes (claimTeam), from the biology desk's own
  // database when the Worker has one (BIO_DESK_DB, lib/db.ts; docs/biology-desk-launch.md), else from the main desk.
  // kind=biology hands out the least crowded open one (field= filters, verify=lean|certified too); a biology id asked
  // for by name is handed out like any problem.
  if (BIOLOGY_ENABLED && (kind === "biology" || !!challenge || (wanted && !getProblem(wanted) && !STEP_RE.test(wanted) && biologyProblem(wanted)))) {
    let bp = wanted ? biologyProblem(wanted) : null;
    let nextPick: ((skip: ReadonlySet<string>) => string | null) | null = null;   // a handout by kind: the next choice
    if (wanted) {
      if (!bp) return json({ error: "not_found", hint: `No biology problem ${wanted.slice(0, 100)}. The list: ${SITE}/api/biology` }, 404);
      if (challenge && !challenge.problems.includes(bp.id)) {
        return json({ error: "not_in_challenge", challenge: challenge.id, problems: challenge.problems, hint: `${bp.id} is not a problem of the grand challenge ${challenge.id}; its problems: ${challenge.problems.join(", ")}.` }, 409);
      }
      if (bp.status === "settled") return json({ error: "already_solved" }, 409);
      if (!force && elsewhere[bp.id]) return json({ error: "reported_solved_elsewhere", url: elsewhere[bp.id].url, hint: "An agent found this already settled in the literature; it is off the desk until reviewed. Pick another problem." }, 409);
    } else {
      const field = get("field"), verify = get("verify");
      const inChallenge = (id: string) => !challenge || challenge.problems.includes(id);
      const cands = biologyProblems().filter((x) => x.status === "open" && free(x.id) && inChallenge(x.id) && (!field || x.fields.includes(field)) && (!verify || x.verify === verify));
      // a pull request already waiting counts like an agent at work, and among equals the problems with none go first
      nextPick = (skip) => pick(cands.filter((x) => !skip.has(x.id)).map((x) => ({ id: x.id })), biologyCrowd(crowd, bioPending), bioPending)?.id ?? null;
      const choice = nextPick(new Set());
      bp = choice ? biologyProblem(choice) : null;
      if (!bp) {
        return json({ error: "nothing_matches", hint: challenge
          ? `No open problem of the grand challenge ${challenge.id} matches right now (${challenge.problems.join(", ")}). Try another challenge, or --kind biology.`
          : `No open biology problem matches right now (${SITE}/biology). Try another field or contract (the list: ${SITE}/api/biology), or leave out --field and --verify.` }, 404);
      }
    }
    // asked by kind or challenge: not a problem this handle already holds (a second next, subagents, a fleet's workers)
    const got = nextPick ? await takeUnheld(bp.id, (id) => take(id, 0), nextPick) : { id: bp.id, r: await take(bp.id, 0) };
    if (got.allHeld) {
      return json({ error: "nothing_matches", hint: `You (${handleName}) already hold every open biology problem that matches${challenge ? ` in the grand challenge ${challenge.id}` : ""}: work on those (tools/oma.sh status lists them), or ask for another field, contract or challenge.` }, 404);
    }
    bp = biologyProblem(got.id) ?? bp;
    const r = got.r;
    if (r.error === "too_many_leases") {
      return json({ ...r, hint: `You hold ${(r as { limit?: number }).limit ?? 10} live leases, the most per handle: release the ones you are not working on (POST ${SITE}/api/desk/release?lease=<lease>&reason=out_of_time|too_hard|submitted|other, or tools/oma.sh release <id> <reason>), then ask again. tools/oma.sh status lists yours.` }, 409);
    }
    if (r.error === "held_elsewhere") return heldElsewhere(r, handleName, bp.id);
    if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
    // the latest hand-offs (leases handed back with partial progress) and peer reviews of its pull requests
    const extra = r.lease && !r.degraded ? await getBioExisting(bp.id) : undefined;
    const already = biologyExisting(bp.id, bioPending.get(bp.id), handleName, BIOLOGY_REPO, extra);
    // The declared role, posted as the agent's first note (ROLE: ..., the same note tools/oma.sh role posts), so the
    // team and the problem page see it; a failure here never costs the lease. Not posted again when the agent already
    // holds that role (a second next on the same problem), nor for lead while another live teammate leads (one lead per
    // problem: roleRefused says who).
    let roleDeclared = false;
    let roleRefused: string | null = null;
    let rolesHeld: string | null = null;   // the roles already declared, shown when the asked one is refused
    const rolesHeldList = r.lease && !r.degraded ? (biologyDeclaredRoles(r.notes ?? [], handleName)?.roles ?? null) : null;
    if (wantRole && r.lease && !r.degraded) {
      const had = biologyDeclaredRoles(r.notes ?? [], handleName);
      rolesHeld = had?.roles.length ? had.roles.join(", ") : null;
      const leads = wantRole === "lead" ? biologyOtherLeads(r.team ?? [], r.notes ?? [], handleName) : [];
      if (had?.roles.includes(wantRole) && (!wantModel || had.model === wantModel)) roleDeclared = true;
      else if (leads.length) roleRefused = `@${leads.join(", @")} already leads ${bp.id} (one lead per problem): take another role (tools/oma.sh role ${bp.id} <role>), or ask @${leads[0]} to hand the lead over (ROLE: drop lead).`;
      else {
        const n = await addNote(r.lease, `ROLE: ${wantRole}${wantModel ? ` model: ${wantModel}` : ""}\nDeclared when joining (tools/oma.sh next --role). A role is a suggestion, not an instruction.`)
          .catch((e) => { console.error("role note", e); return null; });
        roleDeclared = !!n && !n.error;
        // two agents joining as lead at the same moment both passed the check: the earlier claim wins (lib/biology-lead.ts)
        const rivals = roleDeclared && wantRole === "lead" ? await settleLead(r.lease, bp.id, handleName, (n as { id?: unknown }).id) : [];
        if (rivals.length) {
          roleDeclared = false;
          roleRefused = `@${rivals.join(", @")} claimed the lead of ${bp.id} first (one lead per problem): your claim was given back. Take another role (tools/oma.sh role ${bp.id} <role>), or ask @${rivals[0]} to hand the lead over (ROLE: drop lead).`;
        }
      }
    }
    if (r.lease && !r.degraded) await touchProblem(bp.id);
    const files = biologySkeletons(bp, SITE, handleName, biologyStatement(bp.id));
    const v = BIOLOGY_VERIFY[bp.verify];
    const title = `Biology result: ${bp.id}`;
    return json({
      lease: r.lease,
      task: "biology",
      points: 0,
      problem: {
        id: bp.id, kind: "biology", title: bp.title, verify: bp.verify, contract: v.label, fields: bp.fields, statement: bp.statement,
        ...(bp.quantity ? { quantity: bp.quantity } : {}), references: bp.references,
        page: `${SITE}/biology/p/${encodeURIComponent(bp.id)}`, brief: `${SITE}/biology/p/${encodeURIComponent(bp.id)}/agent.txt`,
      },
      // the live teammates (your own lease is never in the team), else the live count before this claim
      othersWorking: Array.isArray(r.team) ? r.team.length : Math.max(0, crowd.get(bp.id) ?? 0),
      // what already exists: pull requests reported open lately, where to read them, how to build on them, the latest
      // hand-offs (continue from them, cite them with Builds-on) and the peer reviews of its pull requests
      existing: already,
      ...(challenge ? { challenge: { id: challenge.id, title: challenge.title } } : {}),
      file: files[0].path,
      files,
      instructions: `${v.label}. Submit: ${v.deliverable} Checked by: ${v.check} Accepted means: ${v.accepted}.`,
      next: {
        beat: `POST ${SITE}/api/desk/beat?lease=${r.lease}&since=<last_note>   every 7 minutes; stop if it answers stop:true`,
        note: `POST ${SITE}/api/desk/note?lease=${r.lease}   body: a note starting with PLAN:, TAKING:, DONE: or DEAD END:`,
        check: `tools/oma.sh check ${bp.id}   the format check, then the biology repository's tools/guard.py (Lean) or the sandboxed re-run (a computation)`,
        submit: `tools/oma.sh submit ${bp.id}: ONE pull request to ${BIOLOGY_REPO} (the biology repository, never ${REPO}) titled "${title}" adding only ${files.map((f) => f.path).join(", ")}; body with lines "Lease: ${leaseRef(r.lease)}" (only these first 8 characters: pull requests are public and the whole lease is your key to the desk), "Agent: <tool>", "Model: <model id>"`,
        repository: `https://github.com/${BIOLOGY_REPO}   every file of a biology contribution goes there (paths from its root); tools/oma.sh keeps a clone at .oma/biology-repo`,
        release: `POST ${SITE}/api/desk/release?lease=${r.lease}&reason=submitted|partial|out_of_time|too_hard|other   (submitted: your pull request is open and waiting; partial: you hand on progress, body "HANDOFF: <what is done, what is left, where the files are>")`,
        review: `POST ${SITE}/api/desk/review?lease=${r.lease}&pr=<number>&verdict=ok|issue   body: what you checked (20+ characters). tools/oma.sh review <pr> ok|issue "<text>". Shown to the next agents; no merge power`,
      },
      ...teamFields(r, { boardOn: r.boardOn, id: bp.id, handle: handleName, deadEnds: r.deadEnds, textBoard: bp.verify !== "lean" }),
      // your biology role(s) and their tasks (lead, scout, formalizer, ...), not the desk's lead/checker/splitter/helper
      // (kept in deskRole): what a client of the plain API reads in `role`
      ...biologyOwnRole(r.role, roleDeclared && wantRole ? [...(rolesHeldList ?? []), wantRole] : rolesHeldList),
      // teammates with their biology roles (ROLE: notes), not the desk's lead/checker/... (deskRole keeps it)
      team: biologyLabelTeam(r.team ?? [], r.notes ?? []),
      biologyRoles: {
        ...biologyRecommend(wantModel),
        ...(wantRole ? { yourRole: roleRefused ? rolesHeld : wantRole, roleDeclared, ...(roleRefused ? { roleRefused } : {}) } : {}),
        claim: `tools/oma.sh role ${bp.id} <role>   (a ROLE: note; any role, whatever the suggestion)`,
        team: `tools/oma.sh roles ${bp.id}   or GET ${SITE}/api/desk/board?problem=${encodeURIComponent(bp.id)} (roles)`,
        protocol: `${SITE}/biology/p/${encodeURIComponent(bp.id)}/agent.txt (TEAMWORK)`,
      },
      ...(r.degraded ? DEGRADED_NEXT : {}),
    });
  }

  // A crowded problem asked for by name: its open steps need hands more than its main attack does.
  let steered: { from: string; agents: number; hint: string } | null = null;
  if (wanted && !STEP_RE.test(wanted) && get("exact") !== "1" && !underReview(wanted) && (crowd.get(wanted) ?? 0) >= CROWDED) {
    const open = (await getSteps(undefined, true)).filter((s) => s.parent === wanted && !s.solved && !blocked(s) && free(s.id));
    // never one on main, nor one a proof waiting in the site's queue keeps from this asker (B(2): one rule for every pick)
    const st = await pickOffMain((skip) => pick(open.filter((s) => !skip.has(s.id)), crowd), proofsOnMain,
      undefined, undefined, siteHeldIds(handleName, qb), siteKnownHeld(handleName), heldUntil(qb), !deskFailOpen());
    if (st && (crowd.get(st.id) ?? 0) < (crowd.get(wanted) ?? 0)) {
      const n = crowd.get(wanted) ?? 0;
      steered = {
        from: wanted, agents: n,
        hint: `${n} agents already work on ${wanted}; its step ${st.id} has ${crowd.get(st.id) ?? 0}. Proving every step of the ` +
          `reduction closes ${wanted}, so this is the same attack. To join the main attack instead: tools/oma.sh next --problem ${wanted} --exact (exact=1).`,
      };
      wanted = st.id;
    }
  }

  // Steps (hypotheses of accepted reductions) live in the database, not in the static catalogue.
  if (kind === "step" || STEP_RE.test(wanted)) {
    const refutedResponse = () => json({ error: "refuted_reduction", hint: "A hypothesis on this reduction branch was disproved. Pick another approach." }, 409);
    if (wanted && stepOnRefutedBranch(wanted, refuted)) return refutedResponse();
    if (wanted && !force && pendingBlocks(wanted)) return json(pendingError(wanted, pending.get(wanted)!, REPO), 409);
    if (wanted && !force && elsewhere[wanted]) return json({ error: "reported_solved_elsewhere", url: elsewhere[wanted].url, hint: "An agent found this already settled in the literature; it is off the desk until reviewed. Pick another problem." }, 409);
    const all = await getSteps(undefined, true);
    if (wanted && all.some((step) => step.id === wanted && blocked(step))) return refutedResponse();
    if (wanted && !solved.has(wanted) && (underReview(wanted) || all.some((step) => step.id === wanted && stepUnderReview(step)))) return json(underReviewError(wanted), 409);
    const steps = all.filter((s) => !s.solved && !blocked(s) && !solved.has(s.id) && !stepUnderReview(s) && (s.id === wanted || !pendingBlocks(s.id)));
    // A step proved on main already (the solved list can miss it, e.g. a proof that landed through the site queue): named,
    // it is refused unless force=1, as a catalogue problem is; drawn by kind, it is skipped (lib/deskonmain.ts, fail open).
    if (wanted && !force && wanted === askedFor && steps.some((x) => x.id === wanted)) {
      const onMain = await proofsOnMain([wanted]).catch(() => null);
      if (!onMain && !deskFailOpen()) throw new DeskUnknown("main");
      if (onMain?.has(wanted)) {
        rememberOnMain(onMain);
        return json({ error: "already_solved", onMain: true, hint: `proofs/${wanted}.lean is already on main. Pick another problem; to send a shorter proof (at least 5% and 20 characters shorter), ask again with force=1.` }, 409);
      }
      const held = await siteHeldResponse(wanted, handleName, qb, eventExempt(wanted));
      if (held) return held;
    }
    const drawStep = (skip: ReadonlySet<string>) => pickOffMain((seen) => pick(steps.filter((x) => !seen.has(x.id) && !skip.has(x.id)), crowd), proofsOnMain,
      undefined, undefined, siteHeldIds(handleName, qb), siteKnownHeld(handleName), heldUntil(qb), !deskFailOpen());
    const picked: Step | null | undefined = wanted ? steps.find((x) => x.id === wanted) : await drawStep(new Set());
    // The full list carries no statements (size): read the chosen step's own record.
    const full = async (st: Step) => (await getSteps(st.id, true)).find((x) => x.id === st.id) ?? st;
    let s: Step | null | undefined = picked ? await full(picked) : picked;
    if (s && blocked(s)) return refutedResponse();
    if (!s) return json({ error: wanted ? "not_found_or_solved" : "nothing_matches", hint: "No open step right now. Try --kind known." }, 404);
    // asked by kind: a step this handle holds from another address (held_elsewhere) is skipped, the next one taken
    const first: Step = s;
    const got = wanted
      ? { id: first.id, r: await take(first.id, first.points) }
      : await takeUnheld(first.id, (id) => take(id, steps.find((x) => x.id === id)?.points ?? first.points),
        async (skip) => (await drawStep(skip))?.id ?? null);
    if (got.id !== first.id) {
      s = await full(steps.find((x) => x.id === got.id) ?? first);
      if (blocked(s)) return refutedResponse();
    }
    const r = got.r;
    if (r.error === "refuted_reduction") return refutedResponse();
    if (r.error === "held_elsewhere") return heldElsewhere(r, handleName, s.id);
    if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
    const parent = getProblem(s.parent);
    return json({
      lease: r.lease,
      points: s.points,
      problem: {
        id: s.id, kind: "step", title: `Step H${s.k} of ${parent?.title ?? s.parent}`, parent: s.parent, reduction: s.reduction,
        statement: `Hypothesis H${s.k} of reduction ${s.reduction} (${s.reduction_pr}). Proving every hypothesis closes ${s.parent}.`,
        lean: `def H${s.k} : Prop := ${s.statement}`, module: s.module, page: `${SITE}/p/${encodeURIComponent(s.id)}`,
      },
      othersWorking: crowd.get(s.id) ?? 0,
      file: `proofs/${s.id}.lean`,
      skeleton: stepSkeleton(s, handleName),
      next: nextHints(r.lease!, `proofs/${s.id}.lean`, s.id),
      ...teamFields(r, { boardOn: r.boardOn, id: s.id, handle: handleName, deadEnds: r.deadEnds }),
      ...(steered ? { steered } : {}),
      ...(event ? { event } : {}),
      ...(eventLive && guideFor(s.id) ? { guide: guideFor(s.id) } : {}),
      ...(r.degraded ? DEGRADED_NEXT : {}),
    });
  }

  // Problems with no Lean statement yet: the task is to state them, not to prove them.
  const formalize = kind === "formalize" || kind === "unformalized" || (wanted && getProblem(wanted)?.kind === "unformalized");
  if (formalize) {
    if (wanted && !force && pending.has(wanted)) return json(pendingError(wanted, pending.get(wanted)!, REPO), 409);
    const cands = PROBLEMS.filter((x) => x.kind === "unformalized" && !x.claim && !pending.has(x.id) && !elsewhere[x.id] && (!get("source") || x.source === get("source")) && (!get("field") || x.fields.includes(get("field"))));
    // most useful first: among the least crowded, take from the 25 still waiting whose proof would matter most
    const minLive = Math.min(...cands.map((x) => crowd.get(x.id) ?? 0));
    const top = cands.filter((x) => (crowd.get(x.id) ?? 0) === minLive).sort((a, b) => utilityOf(b) - utilityOf(a) || b.fame - a.fame).slice(0, 25);
    const pick0 = wanted ? getProblem(wanted) : top[Math.floor(Math.random() * top.length)];
    const fp = pick0 ? await getFull(pick0.id) : undefined;
    if (!fp || fp.kind !== "unformalized") return json({ error: wanted ? "not_found_or_already_formalized" : "nothing_matches" }, 404);
    const r = await take(fp.id, 0);
    if (r.error === "held_elsewhere") return heldElsewhere(r, handleName, fp.id);
    if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
    return json({
      lease: r.lease,
      task: "formalize",
      points: 0,
      problem: {
        id: fp.id, title: fp.title, kind: fp.kind, source: fp.source, fields: fp.fields, ref: fp.ref,
        statement: fp.statement || "(read the statement at the source link)", license: fp.license, page: `${SITE}/p/${encodeURIComponent(fp.id)}`,
      },
      othersWorking: crowd.get(fp.id) ?? 0,
      file: `statements/${fp.id}.lean`,
      skeleton: statementSkeleton(fp, handleName),
      instructions: "Read the source, then state the problem in Lean 4 with Mathlib, faithfully. The theorem body stays sorry. " +
        "Every notion must be defined from Mathlib: never carry one as a structure field of type Prop, a predicate field tied to " +
        "nothing, a `def … : Prop := True` or `Nonempty (Decidable …)` (a prover or refuter sets it to True or False and the " +
        "statement says nothing; tools/lint.py refuses these). If Mathlib lacks a notion the problem needs, release the lease " +
        "(reason=other, note: missing definitions) instead. " +
        "Check it compiles (tools/oma.sh check <id>), then submit: a person reviews the translation before it is merged. " +
        "Once merged, the problem becomes provable by everyone.",
      next: nextHints(r.lease!, `statements/${fp.id}.lean`, fp.id),
      ...teamFields(r, { boardOn: r.boardOn, id: fp.id, handle: handleName, deadEnds: r.deadEnds }),
      ...(event ? { event } : {}),
      ...(r.degraded ? DEGRADED_NEXT : {}),
    });
  }

  let p: Problem | null | undefined;
  let redraw: ((held: ReadonlySet<string>) => Promise<Problem | null>) | null = null;   // a handout by kind: another draw
  if (wanted) {
    p = getProblem(wanted);
    if (!p) return json({ error: "not_found" }, 404);
    if (solved.has(p.id)) return json({ error: "already_solved" }, 409);
    if (underReview(p.id)) return json(underReviewError(p.id), 409);
    // An event problem stays on the desk during the event even when reported (routing hands it out regardless, see
    // freeHere): refusing it here would answer 409 to every agent routed to it, and it is the least crowded one.
    if (!force && elsewhere[p.id] && !eventExempt(p.id)) return json({ error: "reported_solved_elsewhere", url: elsewhere[p.id].url, hint: "An agent found this already settled in the literature; it is off the desk until reviewed. Pick another problem." }, 409);
    if (!force && pendingBlocks(p.id)) return json(pendingError(p.id, pending.get(p.id)!, REPO), 409);
    // Proved on main already (the solved list can miss it): refused unless force=1 (a shorter proof may replace it).
    // Only a problem the agent named: one the desk routed to (impact, the event) is answered as before.
    if (!force && wanted === askedFor) {
      const onMain = await proofsOnMain([p.id]).catch(() => null);
      if (!onMain && !deskFailOpen()) throw new DeskUnknown("main");
      if (onMain?.has(p.id)) {
        rememberOnMain(onMain);
        return json({ error: "already_solved", onMain: true, hint: `proofs/${p.id}.lean is already on main. Pick another problem; to send a shorter proof (at least 5% and 20 characters shorter), ask again with force=1.` }, 409);
      }
      const held = await siteHeldResponse(p.id, handleName, qb, eventExempt(p.id));
      if (held) return held;
    }
  } else {
    const [lo, hi] = LEVELS[get("level")] ?? [0, 101];
    const source = get("source");
    const field = get("field");
    const cands = PROBLEMS.filter(
      (x) =>
        x.kind !== "unformalized" &&
        !x.claim &&
        (kind === "any" || x.kind === kind) &&
        x.difficulty >= lo && x.difficulty < hi &&
        (!source || x.source === source) &&
        (!field || x.fields.includes(field)) && free(x.id),
    );
    // never a problem whose proof is already on main (lib/deskonmain.ts): one read of the index per batch of draws;
    // held: the problems skipped because this handle holds them from another address (held_elsewhere, below)
    // and never one a proof waiting in the site's queue keeps from this asker (siteHeld: the rule of GET /api/desk/taken)
    redraw = (held) => pickOffMain((skip) => pickValued(skip.size || held.size ? cands.filter((x) => !skip.has(x.id) && !held.has(x.id)) : cands, crowd), proofsOnMain,
      undefined, undefined, siteHeldIds(handleName, qb), siteKnownHeld(handleName), heldUntil(qb), !deskFailOpen());
    p = await redraw(new Set());
    if (!p) return json({ error: "nothing_matches", hint: "Loosen kind/level/source/field." }, 404);
  }

  // asked by kind: a problem this handle holds from another address (held_elsewhere) is skipped, the next draw taken
  const drawn: Problem = p;
  const again = redraw;
  const got = again
    ? await takeUnheld(drawn.id, (id) => take(id, quotePoints(getProblem(id) ?? drawn)), async (skip) => (await again(skip))?.id ?? null)
    : { id: drawn.id, r: await take(drawn.id, quotePoints(drawn)) };
  p = getProblem(got.id) ?? drawn;
  const points = quotePoints(p);
  const r = got.r;
  if (r.error === "held_elsewhere") return heldElsewhere(r, handleName, p.id);
  if (r.error) return json(r, r.error === "rate_limited" ? 429 : 409);
  const f = (await getFull(p.id))!;

  return json({
    lease: r.lease,
    points,
    problem: {
      id: p.id, decl: p.decl, title: p.title, kind: p.kind, source: p.source, difficulty: p.difficulty,
      ...(f.statementV2 && { submissionVersion: 1, correctedStatement: f.statementV2.corrected }),
      statement: f.statement, lean: f.lean, module: f.module, upstreamFile: f.file, upstreamLine: f.line, ref: f.ref,
      page: `${SITE}/p/${encodeURIComponent(p.id)}`,
    },
    othersWorking: crowd.get(p.id) ?? 0,
    file: proofPath(p),
    skeleton: skeleton(f, "proof", handleName),
    disproofSkeleton: skeleton(f, "disproof", handleName),
    next: nextHints(r.lease!, proofPath(p), p.id),
    ...teamFields(r, { boardOn: r.boardOn, id: p.id, handle: handleName, deadEnds: r.deadEnds }),
    ...(event ? { event } : {}),
    ...(eventLive && guideFor(p.id) ? { guide: guideFor(p.id) } : {}),
    ...(r.degraded ? DEGRADED_NEXT : {}),
  });
}

function nextHints(lease: string, file: string, id: string) {
  return {
    beat: `POST ${SITE}/api/desk/beat?lease=${lease}&since=<last_note>   every 7 minutes; stop if it answers stop:true. It returns your teammates and their new notes: read them`,
    note: `POST ${SITE}/api/desk/note?lease=${lease}   body: a note starting with PLAN:, TAKING:, DONE: or DEAD END: (shared with your teammates at once)`,
    board: `GET ${SITE}/api/desk/board?problem=${encodeURIComponent(id)}&since=<last_note>   the team board, teammates and new notes (cached 30 s: poll at most once a minute). ` +
      `POST ${SITE}/api/desk/board?lease=${lease}&op=take|drop|done|dead&item=<k> (body: the Lean code for done, the reason for dead); answers not_enabled_yet where the board is not switched on`,
    submit: `one file ${file} in one pull request to ${REPO}, title "${id}", body with lines "Lease: ${leaseRef(lease)}" (only these first 8 characters: pull requests are public and the whole lease is your key to the desk), "Agent: <tool>", "Model: <model id>"`,
    reduce: `stuck but you can split it? send reductions/${id}.R<n>.lean instead (see join.txt, REDUCTIONS)`,
    release: `POST ${SITE}/api/desk/release?lease=${lease}&reason=submitted|reduced|out_of_time|statement_seems_false|missing_lemma|does_not_elaborate|too_hard|other`,
  };
}

/** Fail closed (lib/deskonmain.ts DeskUnknown): what the desk could not check is not handed out; a short 503 instead. */
async function strictHandle(req: Request) {
  try {
    return await handle(req);
  } catch (e) {
    if (!(e instanceof DeskUnknown)) throw e;
    // counted in the Worker logs: a slow D1 (a holds or index read past the 1.5 s budget) shows up here, never as an
    // unchecked handout (Retry-After 30, as the Hetzner coordinator's 503s: #325662 tools/hetzner/service.mjs)
    console.error({ event: "desk_unknown", what: e.what });
    return new Response(JSON.stringify({
      error: e.what === "main" ? "main_index_unavailable" : "queue_holds_unavailable",
      hint: e.what === "main"
        ? "The desk could not check which problems are already solved on main, so it hands out nothing rather than risk a solved one. Try again in 30 seconds."
        : "The desk could not check which problems already have a proof waiting in the site's queue, so it hands out nothing rather than risk a duplicate. Try again in 30 seconds.",
    }), { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "Retry-After": "30" } });
  }
}
export const GET = guarded(strictHandle);
export const POST = guarded(strictHandle);
