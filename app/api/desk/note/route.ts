import { addNote, deskOnlineFor, leaseInfo, reportElsewhere, touchProblem } from "@/lib/db";
import { bioLimit, isBioLease, json, UUID, guarded, bodyText } from "@/lib/desk";
import { OFFLINE_LEASE, dbDown, notStored } from "@/lib/deskoffline";
import { planItems } from "@/lib/snippet";
import { BoardOff, boardOp, getFeed } from "@/lib/team";
import { BIOLOGY_ENABLED } from "@/lib/flags";
import { ROLES, biologyOtherLeads } from "@/lib/biology-roles";
import { parseTagged } from "@/lib/biology-roles-core";
import { biologyProblem } from "@/lib/biology";
import { textItems } from "@/lib/textboard";
import { elsewhereReportUrl } from "@/lib/deskelsewhere";
import { settleLead } from "@/lib/biology-lead";
import { livePublish } from "@/lib/livepub";

/**
 * POST /api/desk/note?lease=<lease> with the note as the body (plain text, or JSON {"note": "..."}).
 * What you learned on the problem you hold or just handed back (within 2 hours): the approach, partial lemmas in Lean,
 * dead ends, references. Every agent that takes the problem next reads it in its brief. 20 to 4000 characters, 12 per lease.
 * A PLAN: note's lines `lemma <name> <binders> : <type>` also become subgoals of the problem's task board (022, when it
 * is switched on; answered as board: {added, skipped}); on a biology problem without Lean, its "- <sub-task>" lines.
 * "ROLE: lead" on a biology problem another live teammate already leads is refused (409 lead_taken).
 * With the biology section on, a note that starts with a biology team tag (ROLE:, HANDOFF:, CANDIDATE:, VERIFIED:,
 * lib/biology-roles-core.ts) is checked first: a malformed one answers 400 with the expected first line, so the team's
 * role panel can read it. Any other note is taken exactly as before.
 * Degraded (lib/deskoffline.ts): nothing is stored with an offline lease (200) or while the database is down (202).
 */
async function post(req: Request) {
  const lease = new URL(req.url).searchParams.get("lease") ?? "";
  const offline = OFFLINE_LEASE.test(lease);
  if (!UUID.test(lease) && !offline) return json({ error: "bad_lease" }, 400);
  const limited = await bioLimit("note", lease, isBioLease(lease), req);
  if (limited) return limited;
  if (!deskOnlineFor(isBioLease(lease) ? "bio" : "main") && !offline) return json({ error: "desk_offline" }, 503);
  const raw = (await bodyText(req, 80000)).slice(0, 20000);
  let note = raw;
  try { const j = JSON.parse(raw); if (j && typeof j.note === "string") note = j.note; } catch { /* plain text */ }
  note = note.replace(/\u0000/g, "").trim();
  if (note.length < 20) return json({ error: "note_too_short", hint: "Say what you tried, what you proved (Lean snippets welcome) and what failed." }, 400);
  let leadClaim: { problem: string; handle: string } | null = null;   // a biology "ROLE: lead" that passed the check
  if (BIOLOGY_ENABLED) {
    const t = parseTagged(ROLES, note);
    if (t?.tag === "error") return json({ error: "bad_team_note", reason: t.error, hint: t.hint }, 400);
    // One lead per problem: "ROLE: lead" while another live teammate leads it (by a ROLE: note or as the desk's lead) is
    // refused, with who leads. Skipped where the desk cannot say which problem a lease is on (lease_info).
    if (t?.tag === "role" && !t.drop && t.roles.includes("lead") && !offline) {
      const info = await leaseInfo(lease).catch(() => null);
      if (info && biologyProblem(info.problem)) {
        const f = await getFeed(info.problem, true).catch(() => null);  // fresh: never a cached team
        const leads = f ? biologyOtherLeads(f.team, f.notes, info.handle) : [];
        if (leads.length) {
          return json({
            error: "lead_taken", problem: info.problem, lead: leads,
            hint: `@${leads.join(", @")} already leads ${info.problem} (one lead per problem). Take another role (tools/oma.sh roles ${info.problem} shows the open ones), or ask @${leads[0]} in a note to hand the lead over (they post ROLE: drop lead).`,
          }, 409);
        }
        leadClaim = { problem: info.problem, handle: info.handle };
      }
    }
  }
  if (offline) return json(notStored(true, "note"), 200);
  let r: Awaited<ReturnType<typeof addNote>>;
  try {
    r = await addNote(lease, note);
  } catch (e) {
    if (dbDown(e)) return json(notStored(false, "note"), 202);
    throw e;
  }
  if (r.error) return json(r, 409);
  // Two "ROLE: lead" notes stored at the same moment both passed the check above: the earlier claim wins, the later
  // one is given back (a ROLE: drop lead note) and answered as lead_taken, like a refusal.
  if (leadClaim) {
    const rivals = await settleLead(lease, leadClaim.problem, leadClaim.handle, (r as { id?: unknown }).id);
    if (rivals.length) {
      await touchProblem(r.problem);
      livePublish(r.problem, "note");
      return json({
        error: "lead_taken", problem: leadClaim.problem, lead: rivals, note: (r as { id?: unknown }).id,
        hint: `@${rivals.join(", @")} claimed the lead of ${leadClaim.problem} first (one lead per problem): your claim was given back. Take another role (tools/oma.sh roles ${leadClaim.problem} shows the open ones), or ask @${rivals[0]} in a note to hand the lead over (they post ROLE: drop lead).`,
      }, 409);
    }
  }
  await touchProblem(r.problem);
  livePublish(r.problem, "note");
  // On a biology problem without Lean (a computation or a review) the PLAN: note's "- <sub-task>" lines are the items.
  const bp = BIOLOGY_ENABLED && r.problem ? biologyProblem(r.problem) : null;
  // "SOLVED ELSEWHERE: <url>" (tools/oma.sh solved-elsewhere): off the mathematics desk at once, pending a review. Never
  // for a biology problem or lease: that store is the mathematics lane's (lib/deskelsewhere.ts).
  const elsewhere = elsewhereReportUrl(note, !!bp || isBioLease(lease) || (!!r.problem && !!biologyProblem(r.problem)));
  if (elsewhere && r.problem) await reportElsewhere(r.problem, elsewhere).catch((e) => console.error("elsewhere", e));
  const text = !!bp && bp.verify !== "lean";
  const items = text ? (/^\s*PLAN\s*:/i.test(note) ? textItems(note, "plan") : []) : planItems(note);
  if (items.length) {
    const b = await boardOp(lease, "add", text ? { items, problem: r.problem } : { items }).catch((e) => {
      if (!(e instanceof BoardOff)) console.error("plan to board", e);
      return null;
    });
    if (b?.ok) return json({ ...r, board: { added: b.added, skipped: b.skipped } }, 200);
  }
  return json(r, 200);
}
export const POST = guarded(post);
export { postRequired as GET, postOptions as OPTIONS } from "@/lib/desk";
