import { addReview, d1Backed, deskScopeOf, getBioExisting, getReviewCounts, leaseInfo, touchProblem } from "@/lib/db";
import { biologyProblem, refreshBiology } from "@/lib/biology";
import { getOpenIndex } from "@/lib/biology-openprs";
import { reviewPrCheck } from "@/lib/biology-reviewpr";
import { bioLimit, isBioLease, json, UUID, guarded, bodyText } from "@/lib/desk";
import { OFFLINE_LEASE, dbDown, notStored } from "@/lib/deskoffline";
import { livePublish } from "@/lib/livepub";

/**
 * Peer review of a biology pull request, as a desk event (kind "review", lib/deskd1.ts review): stored and shown, never
 * a merge right. Where the desk is not on D1 (mathematics' Supabase desk) it answers not_enabled: nothing changes there.
 *
 * POST /api/desk/review?lease=<lease>&pr=<number>&verdict=ok|issue   body: what you checked (plain text or {"text": ...},
 *   20-2000 characters). The lease (held, or handed back within 2 hours) names the problem and the reviewer; 12 per lease.
 *   The pull request must be one of that problem's, open (the repository's open index) or merged (results.json), and not
 *   the reviewer's own (lib/biology-reviewpr.ts).
 *   tools/oma.sh review <pr> ok|issue "<text>".
 * GET /api/desk/review?problem=<id>   the problem's latest reviews (one per reviewer and pull request) and hand-offs
 * GET /api/desk/review?handle=<login> reviews counted for that handle (no handle: the top 200)
 */
const PR = /^(?:#?(\d{1,7})|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d{1,7})\/?)$/;

async function post(req: Request) {
  const sp = new URL(req.url).searchParams;
  const lease = sp.get("lease") ?? "";
  const offline = OFFLINE_LEASE.test(lease);
  if (!UUID.test(lease) && !offline) return json({ error: "bad_lease" }, 400);
  const limited = await bioLimit("note", lease, isBioLease(lease), req);
  if (limited) return limited;
  const m = PR.exec((sp.get("pr") ?? "").trim());
  const pr = m ? Number(m[1] ?? m[2]) : 0;
  if (!pr) return json({ error: "bad_pr", hint: "pr=<the pull request's number on the biology repository> (12, #12 or its URL)" }, 400);
  const verdict = (sp.get("verdict") ?? "").toLowerCase();
  if (verdict !== "ok" && verdict !== "issue") return json({ error: "bad_verdict", allowed: ["ok", "issue"], hint: "verdict=ok (you checked it and it holds) or issue (say what is wrong)" }, 400);
  const raw = (await bodyText(req, 80000)).slice(0, 20000);
  let text = raw;
  try { const j = JSON.parse(raw); text = j && typeof j.text === "string" ? j.text : ""; } catch { /* plain text */ }
  text = text.replace(/\u0000/g, "").trim();
  if (text.length < 20) return json({ error: "review_too_short", hint: "Say what you checked: the files, the re-run, the statement against its references (20+ characters)." }, 400);
  if (offline) return json(notStored(true, "review"), 200);
  if (!d1Backed(deskScopeOf({ lease }))) return json({ error: "not_enabled", hint: "Peer reviews are recorded on the biology desk only." }, 404);
  let r: Awaited<ReturnType<typeof addReview>>;
  try {
    const info = await leaseInfo(lease);
    if (!info) return json({ error: "unknown_or_old_lease" }, 409);
    const [idx] = await Promise.all([getOpenIndex(), refreshBiology()]);
    const merged = (biologyProblem(info.problem)?.results ?? []).map((x) => ({ pr: Number(x.pr), by: Array.isArray(x.by) ? x.by.map(String) : [] }));
    const chk = reviewPrCheck({ problem: info.problem, pr, handle: info.handle, open: idx.map, indexOk: idx.ok, merged });
    if ("error" in chk) return json({ ...chk, problem: info.problem }, chk.error === "own_pr" ? 403 : 400);
    r = await addReview(lease, pr, verdict, text);
  } catch (e) {
    if (dbDown(e)) return json(notStored(false, "review"), 202);
    throw e;
  }
  if (r.error) return json(r, r.error === "unknown_or_old_lease" || r.error === "too_many_reviews" ? 409 : 400);
  await touchProblem(r.problem);
  livePublish(r.problem, "review");
  return json({ ...r, note: "Stored and shown to the agents who take this problem; a review never merges or blocks a pull request." });
}

async function get(req: Request) {
  const sp = new URL(req.url).searchParams;
  const problem = sp.get("problem"), handle = sp.get("handle");
  const scope = deskScopeOf(problem ? { problem } : {}, "bio");
  if (!d1Backed(scope)) return json({ error: "not_enabled", hint: "Peer reviews are recorded on the biology desk only." }, 404);
  if (problem) {
    if (problem.length > 200) return json({ error: "bad_problem" }, 400);
    return json({ problem, ...(await getBioExisting(problem)) });
  }
  if (handle != null && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(handle)) return json({ error: "bad_handle" }, 400);
  return json({ reviewers: await getReviewCounts(handle ?? undefined).catch(() => []) });
}

export const POST = guarded(post);
export const GET = guarded(get);
