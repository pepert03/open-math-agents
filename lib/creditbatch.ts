import { AsyncLocalStorage } from "node:async_hooks";

// Keep tools/credit_batch.py in sync. Conservative budget: 21/item + 14 shared = 644 calls;
// includes Cache API/D1 initialization headroom. See CHANGES.md for the count.
export const MAX_CREDIT_BATCH_ITEMS = 30;

/** Request-local staging. The single route still validates every item; no staged success is sent to a caller. */
export type CreditWrite = { fn: string; args: Record<string, unknown> };
export type CreditResult = { status: number; body: Record<string, unknown> };
const staging = new AsyncLocalStorage<CreditWrite[]>();
const tokens = new AsyncLocalStorage<Map<string, Promise<Record<string, unknown> | null>>>();

/** Whether this request only stages its credit writes (under /api/verdict/batch): its ok is not a commit yet. */
export const creditStaging = () => staging.getStore() !== undefined;

export function stageCredit(fn: string, args: Record<string, unknown>): boolean {
  const writes = staging.getStore();
  if (!writes || !["verdict2", "verdict3", "register_reduction", "log"].includes(fn)) return false;
  writes.push({ fn, args });
  return true;
}

export function batchToken(jwt: string, verify: () => Promise<Record<string, unknown> | null>) {
  const cache = tokens.getStore();
  if (!cache) return verify();
  let result = cache.get(jwt);
  if (!result) { result = verify(); cache.set(jwt, result); }
  return result;
}

export const withBatchTokens = <T>(run: () => Promise<T>) => tokens.run(new Map(), run);

/** Bounded preparation, ordered writes/results. Missing dependent steps remain retryable until their parent commits. */
export async function creditBatch(
  items: unknown[], prepare: (item: unknown) => Promise<Response>,
  commit: (writes: CreditWrite[]) => Promise<CreditResult[]>,
): Promise<(CreditResult & { index: number })[]> {
  const prepared: { result: CreditResult; writes: CreditWrite[] }[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, async () => {
    while (next < items.length) {
      const index = next++, writes: CreditWrite[] = [];
      let result: CreditResult;
      try {
        const response = await staging.run(writes, () => prepare(items[index]));
        result = { status: response.status, body: await response.json() };
      } catch { result = { status: 503, body: { error: "desk_unavailable" } }; }
      prepared[index] = { result, writes };
    }
  }));
  const pending = prepared.flatMap(({ result, writes }, index) =>
    result.status < 300 && result.body.ok === true && writes.length === 1 ? [{ index, write: writes[0] }] : []);
  if (pending.length) {
    let results: CreditResult[];
    try {
      results = await commit(pending.map(p => p.write));
      if (results.length !== pending.length) throw new Error("incomplete batch");
    } catch {
      // A timeout can follow a commit. Retry is safe; never infer an acknowledgement.
      results = pending.map(() => ({ status: 503, body: { error: "desk_unavailable" } }));
    }
    pending.forEach((p, i) => { prepared[p.index].result = results[i]; });
  }
  return prepared.map(({ result, writes }, index) => {
    if (writes.length > 1) result = { status: 503, body: { error: "invalid_credit_plan" } };
    // Preparation only saw the pre-commit database. A missing step/target may be defined by another
    // item (including a parent whose own preparation/commit failed). Never discard the child's credit
    // on that snapshot, even when raw GitHub returned 404. Revalidate on a later request, without
    // extra reads or unbounded dependency rounds in this request. The single route is unchanged.
    if (result.body.error === "unknown_step" || result.body.error === "unknown_target")
      result = { status: 503, body: { ...result.body, error: "step_not_registered_yet" } };
    return { index, ...result };
  });
}
