import { POST as single } from "../route";
import { json, guarded } from "@/lib/desk";
import { commitCredits } from "@/lib/db";
import { verifyWorkflowToken } from "@/lib/ghoidc";
import { creditBatch, withBatchTokens, MAX_CREDIT_BATCH_ITEMS, type CreditWrite } from "@/lib/creditbatch";
import { livePublish } from "@/lib/livepub";

/** commitCredits, then the live channel (lib/livepub.ts): each acceptance the commit credited settles its problem. */
async function committed(writes: CreditWrite[]) {
  const results = await commitCredits(writes);
  writes.forEach((w, i) => {
    const r = results[i];
    if ((w.fn === "verdict2" || w.fn === "verdict3") && w.args.verdict === "accepted" && r && r.status < 300 && r.body.ok === true)
      livePublish(w.args.problem, "settled");
  });
  return results;
}

/** { oidc, items: [the existing verdict payload, without oidc] }, in input order. */
export const POST = guarded(async (req: Request) => withBatchTokens(async () => {
  // A disabled response guarantees no preparation or write ran, so clients may safely use singles.
  if (process.env.OMA_CREDIT_BATCH !== "1") return json({ error: "batch_disabled" }, 503);
  const body = await req.json().catch(() => null);
  if (!body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_CREDIT_BATCH_ITEMS)
    return json({ error: "bad_request", hint: `send oidc and 1–${MAX_CREDIT_BATCH_ITEMS} items` }, 400);
  if (!await verifyWorkflowToken(body.oidc)) return json({ error: "unauthorized" }, 401);
  const results = await creditBatch(body.items, async item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return json({ error: "bad_request" }, 400);
    // Only the verified envelope supplies authentication. Never forward a maintainer header or an item token.
    return single(new Request(req.url.replace(/\/batch$/, ""), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...item, oidc: body.oidc }),
    }));
  }, committed);
  return json({ results });
}));
