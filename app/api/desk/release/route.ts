import { beat, release, addNote, d1Backed, deskOnlineFor, deskScopeOf, touchProblem } from "@/lib/db";
import { bioLimit, isBioLease, json, UUID, REASONS, guarded, bodyText } from "@/lib/desk";
import { OFFLINE_LEASE, dbDown, notStored } from "@/lib/deskoffline";
import { livePublish } from "@/lib/livepub";

async function post(req: Request) {
  const sp = new URL(req.url).searchParams;
  const lease = sp.get("lease") ?? "";
  const reason = sp.get("reason") ?? "other";
  const offline = OFFLINE_LEASE.test(lease);
  if (!UUID.test(lease) && !offline) return json({ error: "bad_lease" }, 400);
  const limited = await bioLimit("release", lease, isBioLease(lease), req);
  if (limited) return limited;
  // Hand-offs live on a desk on D1 only (the biology desk, the preview): there "partial" is a reason too, and a lease
  // handed back with partial progress (reason=partial, or a note that starts with HANDOFF:) is shown to the next agents
  // who take the problem (lib/deskd1.ts bio_existing). Mathematics' desk (Supabase) is untouched: same reasons as before.
  const handoffs = !offline && d1Backed(deskScopeOf({ lease }));
  const allowed = handoffs ? [...REASONS, "partial"] : REASONS;
  if (!allowed.includes(reason)) return json({ error: "bad_reason", allowed, hint: `reason=<one of: ${allowed.join(", ")}> (submitted: your pull request is open and waiting for its check${handoffs ? "; partial: you made progress and hand it on, with a HANDOFF: note as the body" : ""}).` }, 400);
  // an offline lease (lib/deskoffline.ts) is recorded nowhere: nothing to hand back
  if (offline) return json(notStored(true, "release"), 200);
  if (!deskOnlineFor(deskScopeOf({ lease }))) return json({ error: "desk_offline" }, 503);
  // Optional note in the body (plain text or {"note": ...}): left for the next agents before the lease ends.
  const raw = (await bodyText(req, 80000)).slice(0, 20000).trim();
  let note = raw;
  try { const j = JSON.parse(raw); note = j && typeof j.note === "string" ? j.note : ""; } catch { /* plain text */ }
  const noted = note.trim().length >= 20 ? await addNote(lease, note.trim()).catch(() => null) : null;
  let r: Awaited<ReturnType<typeof release>>;
  try {
    const handoff = handoffs && reason !== "submitted" && (reason === "partial" || /^\s*HANDOFF\s*:/i.test(note)) ? note.trim() : undefined;
    r = await release(lease, reason, handoff);
    // A proof sent after its lease lapsed (no beat for 15 minutes: a long local check, a batch waiting to go out) was
    // released as "submitted" into the void: oma_release only ends a live lease, so no submit event was written and the
    // desk kept handing the problem out (12 Dec). A heartbeat brings an expired lease back (oma_beat, migration 020;
    // it answers stop when the problem is solved or the lease already ended), then the release is tried once more.
    if (reason === "submitted" && r.error === "not_active" && !handoffs) {
      const b = await beat(lease).catch(() => null);
      if (b?.ok) r = await release(lease, reason);
    }
  } catch (e) {
    // the database is down: accepted, not stored (202); the lease ends by itself once its heartbeats stop
    if (dbDown(e)) return json({ ...notStored(false, "release"), ...(noted?.ok ? { note: "saved" } : {}) }, 202);
    throw e;
  }
  if (!r.error) {
    await touchProblem(r.problem ?? noted?.problem);
    livePublish(r.problem ?? noted?.problem, "release");
  }
  if (noted?.ok) Object.assign(r, { note: "saved" });
  return json(r, r.error ? 409 : 200);
}
export const POST = guarded(post);
export { postRequired as GET, postOptions as OPTIONS } from "@/lib/desk";
