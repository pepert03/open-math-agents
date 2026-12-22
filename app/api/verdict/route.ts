import { reductionHypotheses } from "@/lib/auditstatic";
import { timingSafeEqual } from "node:crypto";
import { verdict2, registerReduction, deskOnline, getStepsStrict, logEvent } from "@/lib/db";
import { getProblem } from "@/lib/catalog";
import { json, guarded } from "@/lib/desk";
import { mergeTime, pointsAtMerge } from "@/lib/points";
import { REDUCTION_FILE_RE, STEP_RE, parseStep, reductionNamespace, reductionModule } from "@/lib/steps";
import { reductionFile } from "@/lib/stepinfo";
import { REPO, SITE } from "@/lib/site";
import { receiptAsPr } from "@/lib/submitcore";
import { submitStore } from "@/lib/submitenv";
import { acceptKillRecord, acceptedCreditGate } from "@/lib/acceptshadow";
import { verifyWorkflowToken } from "@/lib/ghoidc";
import { creditCandidates, verdict3 } from "@/lib/team";
import { stripComments, usedNotes } from "@/lib/snippet";
import { dbDown } from "@/lib/deskoffline";
import { claimedSource, mergedSource, type ClaimedSource } from "@/lib/mergedsource";
import { mergedSourceTrust } from "@/lib/mergedtrust";
import { creditRefusal } from "@/lib/verdictcaller";
import { livePublish } from "@/lib/livepub";
import { creditStaging } from "@/lib/creditbatch";

/** "Agent: claude-code" / "Model: claude-opus-5-5" lines in the pull request body. Free text, shown as credit. */
function creditLine(body: string, key: string) {
  const m = body.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "im"));
  return m ? m[1].replace(/[<>`*_\[\]]/g, "").trim().slice(0, 80) || null : null;
}

/**
 * A step the database does not know. If the reduction that defines it is merged, the step exists and only its
 * registration is missing (an earlier credit call failed): answer an error the credit tools retry and keep for a
 * later replay, instead of a final "unknown" that would drop merged work. If GitHub could not say whether that file
 * is merged (429, 5xx, timeout), that is not evidence that it is: a separate retryable error, so the two causes can
 * be told apart.
 */
async function missingStep(id: string, final: "unknown_target" | "unknown_step") {
  const st = parseStep(id);
  const file = st ? await reductionFile(st.reduction) : null;
  if (file?.ok) {
    return json({ error: "step_not_registered_yet", id, reduction: st!.reduction, hint: "Register the reduction that defines this step (replay its pull request), then retry." }, 409);
  }
  if (file && !file.missing) {
    return new Response(JSON.stringify({ error: "step_check_unavailable", id, reduction: st!.reduction, hint: "GitHub could not be asked whether the reduction that defines this step is merged. Retry later." }),
      { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "900" } });
  }
  return json(final === "unknown_target" ? { error: final, target: id } : { error: final, id }, 409);
}

/** GitHub refused or failed the site's own read of the merged file (anonymous calls are limited, shared by every
 * Cloudflare IP): a temporary condition, so 503 with Retry-After, never a 502 that looks final. */
function githubBusy(status: number) {
  return new Response(JSON.stringify({
    error: "github_unavailable", status,
    hint: "The site could not read the merged file from GitHub right now. Nothing is lost: the merger records the credit of every merged pull request itself, and retries until it is recorded.",
  }), { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "900" } });
}

/**
 * Records a merged contribution. The pull request data (merged into main? which single file? who authored it?) is
 * taken only from a trusted caller: the merging workflows, proved by their GitHub OIDC token, or a maintainer with
 * OMA_VERDICT_SECRET. An anonymous {"pr": N} records nothing (lib/verdictcaller.ts): GitHub reports merged=true for
 * every pull request whose head reached main, including one that only reuses the head of another pull request.
 * The PR author (the owner of the agent) is credited as the solver; the agent and model they declared in the
 * PR body are recorded next to it.
 */
async function post(req: Request) {
  if (!deskOnline) return json({ error: "desk_offline" }, 503);
  const b = await req.json().catch(() => null);
  if (!b) return json({ error: "bad_request" }, 400);

  // Optional trusted path for maintainers (manual corrections).
  const secret = process.env.OMA_VERDICT_SECRET ?? "";
  const got = req.headers.get("x-oma-secret") ?? "";
  const maintainer = Boolean(secret && got && got.length === secret.length && timingSafeEqual(Buffer.from(got), Buffer.from(secret)));
  // A maintainer replaying a merged pull request (after an outage) sends the same payload as the verdict workflow and
  // goes through the same checks below, reductions and statements included.
  if (maintainer && !Array.isArray(b.files)) {
    if (typeof b.problem !== "string" || !/^https:\/\/github\.com\//.test(b.pr ?? "") || !["accepted", "rejected", "fault"].includes(b.verdict)) {
      return json({ error: "bad_request" }, 400);
    }
    const p = getProblem(b.problem);
    // a reclassified problem is scored at the merge time (pointsAtMerge): a replay without it could record fewer points
    // than the ledger shows for a merge before the change
    if (p?.was && mergeTime(b.mergedAt) === null) return json({ error: "merged_at_required", hint: "send mergedAt (ISO): when the pull request reached main" }, 400);
    return json(await verdict2({
      problem: b.problem, handle: String(b.handle).slice(0, 39), pr: b.pr, verdict: b.verdict,
      polarity: b.polarity === "disproof" ? "disproof" : "proof", agent: b.agent ?? null, model: b.model ?? null,
      points: p ? pointsAtMerge(p, mergeTime(b.mergedAt)) : Number(b.points ?? 1),
    }));
  }

  // The pull request as the merging workflow read it with its own token, sent with an OIDC token proving where it comes
  // from (or by a maintainer). Nothing else is trusted: an anonymous request records nothing (lib/verdictcaller.ts).
  type PR = { merged: boolean; base: string; handle: string; body: string; mergeSha: string; url: string; openedAt: string | null; files: { filename: string; status: string }[] };
  const when = (x: unknown) => (typeof x === "string" && !Number.isNaN(Date.parse(x)) ? new Date(x).toISOString() : null);
  const claims = b.oidc ? await verifyWorkflowToken(b.oidc) : null;
  let pr: PR;
  // The trusted payload may also carry the merged file (read at mergeSha by the workflow) for when GitHub cannot be read.
  let claimed: ClaimedSource = null;
  // When the file reached main (lib/points.ts pointsAtMerge): points are scored at that time, as the ledger scores them.
  let mergedAt: number | null = null;
  // a receipt credited at the checking server's acceptance (OMA_ACCEPT_CREDIT; not on main yet): its source is the site's
  // own body, whose sha256 the receipt signed (never GitHub's: the file is not there)
  let acceptedAt = false;
  if (b.receipt !== undefined) {
    // A file received through the site (lib/submitcore.ts) and landed by the batch job (tools/site_batch.sh): only from
    // batch-pr.yml, only once the site records it landed at that commit; credited under its receipt's link to the
    // receipt's handle, with the source the site received (GitHub's copy at the commit wins if it answers in time).
    if (!claims || claims.workflow_ref !== `${claims.repository}/.github/workflows/batch-pr.yml@refs/heads/main`) return json({ error: "unauthorized" }, 401);
    const store = submitStore();
    if (!store) return json({ error: "submissions_not_enabled" }, 503);
    const seq = Number(b.receipt);
    if (!Number.isSafeInteger(seq) || seq <= 0 || typeof b.mergeSha !== "string" || !/^[0-9a-f]{40}$/.test(b.mergeSha)) return json({ error: "bad_request" }, 400);
    const rec = await store.receiptForCredit(seq);
    if (!rec) return json({ error: "no_such_receipt" }, 404);
    if (rec.state === "accepted") {
      // (OMA_ACCEPT_CREDIT only: its receipt verified and creditable, mergeSha its env_commit, as owed() gave it; else as
      // any receipt not landed)
      // (OMA_ACCEPT_CREDIT on, the kill switch off: lib/acceptenv.ts, loaded only here; not loadable: off)
      const ae = await import("@/lib/acceptenv").catch(() => null), sh = ae?.acceptShadowEnv();
      const live = !!sh && sh.credit && !sh.kill && (await acceptKillRecord(sh.db)) === null;
      const gate = acceptedCreditGate(rec.state, live, live ? await store.acceptedReceipt(seq) : null, b.mergeSha);
      if (!gate.ok) return json({ error: gate.error, hint: "report the landing to /api/queue first" }, 409);
      acceptedAt = true;
    } else if (rec.state !== "landed" || rec.landedSha !== b.mergeSha) return json({ error: "not_landed", hint: "report the landing to /api/queue first" }, 409);
    pr = receiptAsPr(acceptedAt ? { ...rec, landedSha: b.mergeSha } : rec, SITE, b.status === "modified" ? "modified" : "added");
    // (a body kept in the files' bucket that could not be read now: GitHub's copy only, never an empty payload)
    claimed = rec.bodyUnavailable ? null : { source: rec.content, blob: rec.gitBlob };
    // the landing commit's time (tools/site_batch.sh), else when the site recorded the landing
    // (accepted: when the site recorded the acceptance, its landed_at, whatever the caller sends)
    mergedAt = acceptedAt ? mergeTime(rec.landedAt) : mergeTime(b.mergedAt) ?? mergeTime(rec.landedAt);
  } else {
    const n = Number(b.pr);
    if (!Number.isInteger(n) || n <= 0) return json({ error: "bad_request", hint: "body {\"pr\": <pull request number>}" }, 400);
    const refusal = creditRefusal(b, n, { maintainer, workflow: Boolean(claims) });
    if (refusal) return json(refusal, 403);
    pr = {
      merged: b.merged === true, base: String(b.base), handle: String(b.handle ?? "unknown"), body: String(b.body ?? ""),
      mergeSha: String(b.mergeSha ?? ""), url: String(b.url ?? ""), openedAt: when(b.openedAt),
      files: b.files.map((f: { filename?: unknown; status?: unknown }) => ({ filename: String(f.filename), status: String(f.status) })),
    };
    // A batch pull request (.github/workflows/batch-pr.yml, tools/batch_pr.sh) merges many files: each is credited under
    // its own link, the pull request's URL with "#<path>", since the site keeps one solution or reduction per link.
    const prUrl = `https://github.com/${REPO}/pull/${n}`;
    const batch = String(claims?.workflow_ref ?? "") === `${claims?.repository}/.github/workflows/batch-pr.yml@refs/heads/main`;
    const fileUrl = (batch || maintainer) && pr.files.length === 1 && pr.url === `${prUrl}#${pr.files[0].filename}`;
    if (!/^[0-9a-f]{40}$/.test(pr.mergeSha) || !(pr.url === prUrl || fileUrl)) return json({ error: "bad_request" }, 400);
    claimed = await claimedSource(b);
    // GitHub's merged_at, or the merge commit's time (tools/credit.sh); older callers send none
    mergedAt = mergeTime(b.mergedAt);
  }
  if (!pr.merged || pr.base !== "main") return json({ error: "not_merged" }, 409);
  const files = pr.files;
  // A new file, or (shortest-proof rule) a shorter version of a proof already merged: the verdict workflow merged it
  // only after checking it is at least 5% shorter (tools/prooflen.py).
  const path = files[0]?.filename ?? "";
  const id = path.match(/^proofs\/([^/]+)\.lean$/)?.[1] ?? "";
  const replacing = files.length === 1 && files[0].status === "modified" && Boolean(id);
  if (files.length !== 1 || (files[0].status !== "added" && !replacing)) return json({ error: "not_a_single_new_file" }, 409);

  const handle = pr.handle.slice(0, 39);
  // A statement credit records the formalization of an existing catalogue problem.
  const stm = path.match(/^statements\/([^/]+)\.lean$/);
  if (stm) {
    const sp = getProblem(stm[1]);
    if (!sp) return json({ error: "unknown_problem", id: stm[1] }, 409);
    return json(await logEvent("formalized", sp.id, handle, pr.url));
  }

  // The verifier checked the replacement. Credit records the shorter proof and keeps the first solve.
  if (replacing) return json(await logEvent("shorter", id, handle, pr.url));

  const red = path.match(REDUCTION_FILE_RE);
  if (!red && !id) return json({ error: "not_a_proof" }, 409);
  // Both reduction hypotheses and proof polarity require the actual merged source (lib/mergedsource.ts).
  // OMA_MERGED_SOURCE_TRUST (lib/mergedsource.ts): only a copy from an authenticated workflow (OIDC; a site landing's
  // D1 receipt comes only with one) may stand for GitHub's; a maintainer's copy never does.
  const merged = acceptedAt ? (claimed ? { ok: true as const, src: claimed.source, from: "payload" as const } : { ok: false as const, status: 503 })
    : await mergedSource(`https://raw.githubusercontent.com/${REPO}/${pr.mergeSha}/${path}`, claimed, fetch,
      claims ? mergedSourceTrust() : null);
  if (!merged.ok) return githubBusy(merged.status);
  const src = merged.src;

  // A reduction: register its hypotheses as new steps.
  if (red) {
    const target = red[1];
    const id = `${target}.R${red[2]}`;
    const parentProblem = getProblem(target);
    const parentStep = parentProblem ? null : (await getStepsStrict(target)).find((s) => s.id === target);
    if (!parentProblem && !parentStep) return missingStep(target, "unknown_target");
    const statements = reductionHypotheses(src, reductionNamespace(id));
    if (statements.length < 2 || statements.length > 4) return json({ error: "bad_reduction", found: statements.length }, 409);
    const points = parentProblem ? pointsAtMerge(parentProblem, mergedAt, pr.openedAt) : parentStep!.points;
    return json(await registerReduction({ id, problem: target, handle, pr: pr.url, module: reductionModule(id), statements, points }));
  }

  const body = pr.body;
  const agent = creditLine(body, "Agent");
  const model = creditLine(body, "Model");
  const polarity = /\btheorem\s+OMA\.disproof\b/.test(stripComments(src).code) ? "disproof" : "proof";
  const p = getProblem(id);
  let points: number;
  if (p && p.kind === "unformalized") return json({ error: "not_formalized_yet", id }, 409);
  if (p) points = pointsAtMerge(p, mergedAt, pr.openedAt);
  else if (STEP_RE.test(id)) {
    const step = (await getStepsStrict(id)).find((s) => s.id === id);
    if (!step) return missingStep(id, "unknown_step");
    points = step.points;
  } else return json({ error: "unknown_problem", id }, 409);

  // Teammates whose DONE lemmas the merged proof uses get a share of it, out of the author's (lib/snippet.ts usedNotes;
  // every rule is checked again by oma_verdict3). Only once the task board is switched on (022): before that, and if
  // anything but a database outage goes wrong on that path, the credit is recorded exactly as before.
  const helps = await teamHelps(id, src, body, pr.openedAt);
  if (helps.length) {
    try {
      return json(settled(id, await verdict3({ problem: id, handle, pr: pr.url, verdict: "accepted", polarity, agent, model, points, helps, before: pr.openedAt })));
    } catch (e) {
      if (dbDown(e)) throw e;
      console.error("verdict3", id, e);
    }
  }
  return json(settled(id, await verdict2({ problem: id, handle, pr: pr.url, verdict: "accepted", polarity, agent, model, points })));
}

/** A credited acceptance settles the problem: its team hears it now (lib/livepub.ts), not at its next beat. */
function settled<T>(id: string, r: T): T {
  // under /api/verdict/batch the write is only staged here (ok means "staged"): that route publishes once it committed
  if ((r as { ok?: unknown } | null)?.ok && !creditStaging()) livePublish(id, "settled");
  return r;
}

/** Note ids of teammates' DONE lemmas the merged file uses, posted before the pull request was opened. */
async function teamHelps(id: string, src: string, body: string, before: string | null): Promise<number[]> {
  try {
    const cands = await creditCandidates(id, before);
    return cands?.length ? usedNotes(src, body, cands) : [];
  } catch (e) {
    // the database is down: the whole credit is retried later (the merger keeps it); anything else: no shares
    if (dbDown(e)) throw e;
    console.error("credit candidates", id, e);
    return [];
  }
}
export const POST = guarded(post);
