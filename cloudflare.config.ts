import { bindings, defineConfig, defineWorker, triggers } from "cf/config";

export default defineConfig({
  worker: defineWorker({
    name: "open-math-agents",
    entrypoint: "./worker/entry.ts",
    compatibilityDate: "2026-11-10",
    // Custom domains (zones on this account). Kept here so a forced deploy never drops them. shipfastwith.me is the old
    // address: a redirect rule on its zone sends every request to lefttosolve.com before it reaches the Worker.
    domains: ["lefttosolve.com", "www.lefttosolve.com", "shipfastwith.me", "www.shipfastwith.me"],
    // No open-math-agents.openmathagents.workers.dev address: requests there skip the lefttosolve.com zone's rules (WAF,
    // the per-IP rate limit on /api/submit and /api/queue: docs/site-submissions.md). Set here because a forced deploy
    // re-applies this file. (The deploy workflow's smoke test uses lefttosolve.com.)
    workersDev: false,
    // Nor Preview URLs (https://<version prefix>-open-math-agents.openmathagents.workers.dev): they serve the deployed
    // version under workers.dev too, and `cf deploy` prints each version id in the public Actions log. Unset, the CLI
    // sends nothing and Cloudflare keeps the setting it has (on): so it is set here.
    previewUrls: false,
    // Workers Logs for 1% of requests (enough to rank the CPU-heavy routes; console.error lines are sampled too). Kept
    // here because a deploy resets what is set in the dashboard. Sampling is per request, so an ALERT line is usually
    // not kept: what must not be lost is stored, not only logged (the merged-source trust trip: DESK_KV
    // credit:merged-source-trust-off:v1 and the SUBMISSIONS row merged_source_trust, lib/mergedsource.ts).
    observability: { enabled: true, headSamplingRate: 0.01 },
    // The Worker's cron (worker/entry.ts scheduled), every minute: bounded steps of the bodies' backfill from D1 to the
    // Hugging Face bucket while SUBMIT_BLOB_BACKFILL is "1" (lib/submitenv.ts runBlobBackfill; SUBMIT_BLOB_BACKFILL_STEPS
    // of them, within 110 s: the next minute's run finds the lease taken); otherwise it returns at once. Declared here
    // because a forced deploy re-applies this file.
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      // Static files skip the Worker (free, unlimited): build assets and the map layout.
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*", "!/map-data.json", "!/favicon.ico", "!/icon-*", "!/apple-touch-icon.png", "!/apple-touch-icon-precomposed.png", "!/logo-mark.png", "!/og.jpg", "!/certificate-key.json", "!/sponsor-logos/*", "!/research-data/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      // Public settings (also read at build time: NEXT_PUBLIC_* are inlined into the pages).
      NEXT_PUBLIC_SITE_URL: bindings.text("https://lefttosolve.com"),
      NEXT_PUBLIC_SUPPORT_URL: bindings.text("https://ko-fi.com/guillaumebaud"),
      NEXT_PUBLIC_SPONSOR_URL: bindings.text("https://ko-fi.com/guillaumebaud"),
      // This Supabase project has 016 but neither 022 nor 029. Remove each override only
      // after verifying its oma_api routes. The separate D1 biology desk never uses these flags.
      OMA_SUPABASE_SWARM: bindings.text("0"),
      OMA_SUPABASE_TELEMETRY: bindings.text("0"),
      // The desk's live channel (lib/livepub.ts): relays (wss://..., comma separated) that get a signed wake-up event
      // after each write to a problem's team, for tools/oma.sh listen. "" (default): off. Its key, OMA_LIVE_NSEC (32
      // random bytes in hex), is a Worker secret (wrangler secret put), not declared here.
      OMA_LIVE_RELAYS: bindings.text(""),
      SUPABASE_URL: bindings.text("https://fcuptmutkcstnaxmqsmg.supabase.co"),
      // Set with the secrets API, never in this file.
      SUPABASE_PUBLISHABLE_KEY: bindings.secret(),
      OMA_DB_SECRET: bindings.secret(),
      OMA_IP_SALT: bindings.secret(),
      OMA_VERDICT_SECRET: bindings.secret(),
      // Ed25519 private key (PKCS#8, base64) that signs contribution certificates; public key: public/certificate-key.json
      CERT_SIGNING_KEY: bindings.secret(),
      // Optional, not declared here (login stays off without them; docs/auth-setup.md): SESSION_SECRET and
      // OAUTH_{GITHUB,GOOGLE,X,LINKEDIN}_CLIENT_{ID,SECRET}, set as Worker secrets (wrangler secret put), which a deploy keeps.
      // Full statements, Lean sources, the full-text index and the pinned upstream Lean files (data/gen/catalog.sql).
      CATALOG: bindings.d1({ id: "740a3c15-d8dd-460c-bcdd-938e38df77b7", name: "oma-catalog" }),
      // The biology desk's own database (docs/biology-desk-launch.md): leases, notes, board and roles of biology problems.
      BIO_DESK_DB: bindings.d1({ id: "a2e1fe14-516b-4f4d-a156-95fd98ddb13e", name: "lts-bio-desk" }),
      // Global copy of the desk's shared reads (lib/db.ts): Supabase answers each about once per TTL worldwide.
      DESK_KV: bindings.kv({ id: "90a53a15263c48389984466206d94e6c" }),
      // Submissions through the site (lib/submitenv.ts): the oma-submissions database (created 1 Dec). Without the binding
      // /api/submit answers 503 and clients send [batch]
      // pull requests as before. The tables are created on first use.
      SUBMISSIONS: bindings.d1({ id: "6492f234-f041-4a5a-8e0b-9182b8819410", name: "oma-submissions" }),
      // Problems proposed through the "Submit a problem" form (lib/proposals.ts, docs/problem-proposals.md): the
      // lts-proposals database (created 11 Dec 2026, owner's go). The tables are created on first use. The owner key is a
      // Worker secret, PROPOSALS_OWNER_KEY, never in this file.
      PROPOSALS_DB: bindings.d1({ id: "9ff574fb-25b1-4978-a71b-227268874af1", name: "lts-proposals" }),
      // The size of that database past which /api/submit receives nothing (507 site_full; D1 holds 10 GB): declared
      // here because the deploy (hourly, --force) replaces variables set in the dashboard. lib/submitenv.ts
      SUBMIT_DB_MAX_BYTES: bindings.text("7000000000"),
      // Where /api/submit puts the files' contents (lib/hfbucket.ts, lib/submitenv.ts submitBlobMode): "d1" (as before),
      // "shadow" (D1, and a copy in the Hugging Face bucket Left-To-Solve/proof-intake that never fails a submission) or
      // "hf" (the bucket only: no receipt when it fails; D1 keeps a row marked store = 'hf', and claims read the bucket).
      // Declared because the hourly deploy (--force) replaces variables set in the dashboard. The bucket's keys,
      // HF_S3_KEY_ID and HF_S3_SECRET, are Worker secrets (wrangler secret put), not declared here: a deploy keeps them.
      // Owner's go, 17 Dec: shadow first to prove the bucket writes in production, then "hf" (rollback: "d1").
      SUBMIT_BLOB_STORE: bindings.text("hf"),
      // The move of the bodies already in D1 to that bucket (lib/submitstore.ts blobBackfillStep, run by the cron above):
      // "1" runs one step a minute while SUBMIT_BLOB_STORE is "hf" (each body copied, read back and checked before its D1
      // copy is cleared); "0" (default) does nothing. SUBMIT_BLOB_BACKFILL_BATCH: rows per step (1 to 1000; 100). Progress:
      // GET /api/submit blobStore.backfill. Declared because the hourly deploy (--force) replaces dashboard variables.
      SUBMIT_BLOB_BACKFILL: bindings.text("1"),
      SUBMIT_BLOB_BACKFILL_BATCH: bindings.text("300"),
      // Steps per cron run (lib/submitstore.ts blobBackfillRun; 1 to 20, default 1 = one step a minute): run back to back,
      // each one whole (its lease, its read-back check), none started 110 s after the run began, the run stopped by any
      // failure but the gateway's throttling (a pause, then on: BACKFILL_THROTTLE_PAUSES), at most 1,800 rows a run (the
      // Workers subrequest limit). "20": steps of at most 4 MB of bodies each (BACKFILL_MAX_BYTES) leave a run room.
      SUBMIT_BLOB_BACKFILL_STEPS: bindings.text("20"),
      // A second copy of the bodies off Hugging Face (lib/hfbucket.ts R2Mirror, lib/submitenv.ts submitBlobMirror): "r2"
      // puts every body written to the bucket above (the door in "shadow"/"hf", each backfill step) in the R2 bucket
      // lts-proof-bodies too (one of the same size and stored SHA-256 already there: skipped); a failure there is counted
      // (GET /api/submit blobStore.mirror), never fatal to a submission; a backfill row whose R2 put failed stays in D1,
      // retried later. Claims and credit read it when the Hugging Face bucket cannot serve a body. "off"
      // (default): no writes. Declared because the hourly deploy (--force) replaces variables set in the dashboard.
      SUBMIT_BLOB_MIRROR: bindings.text("r2"),
      // The bucket's hourly reconciliation (lib/submitenv.ts runBlobReconcile, from the cron above): "1" lists the bucket
      // (ListObjectsV2, 1,000 keys a request, read-only) and compares keys and sizes with D1's rows marked 'hf', counts
      // logged (event blob_reconcile); "0" (default): nothing. Declared because the hourly deploy (--force) replaces
      // variables set in the dashboard.
      SUBMIT_BLOB_RECONCILE: bindings.text("1"),
      // The R2 bucket itself (created 17 Dec 2026, owner's go).
      BLOB_MIRROR: bindings.r2({ name: "lts-proof-bodies" }),
      // Phase C1b merged-source trust (lib/mergedsource.ts, lib/mergedtrust.ts): "1" lets an authenticated credit copy
      // stand for GitHub's raw read, with a 1% audit. Off ("0") until the owner turns it on here: declared because the
      // hourly deploy (--force) replaces variables set in the dashboard. An audit's trip (DESK_KV
      // credit:merged-source-trust-off:v1) keeps it off whatever this says.
      OMA_MERGED_SOURCE_TRUST: bindings.text("1"),
      // Fail closed (21 Dec 2026, owner's call): the desk hands out nothing it could not check against the site's copy of
      // main and the queue's holds (503, Retry-After 30), and the door neither receipts files it could not check nor an
      // exact copy of main (for clients that say they understand: "accepts"). "1" brings back the old fail-open
      // behaviour, each on its own: DESK_FAIL_OPEN the desk, SUBMIT_FAIL_OPEN the door. Declared because the hourly
      // deploy (--force) replaces variables set in the dashboard.
      DESK_FAIL_OPEN: bindings.text("0"),
      SUBMIT_FAIL_OPEN: bindings.text("0"),
      // Phase B bulk credit (app/api/verdict/batch, migration 034; step 2, 17 Dec, owner's go): "1" lets the batch and site
      // lanes send their verdicts in bulk. "0" turns it off; the lanes then send them one by one. Declared here because the
      // hourly deploy (--force) replaces variables set in the dashboard.
      OMA_CREDIT_BATCH: bindings.text("1"),
      // SHADOW of credit at the checking server's accept (lib/acceptshadow.ts, the queue's 'accept' action): "1" records in
      // sub_accept what crediting hz1's accepts would decide, and changes nothing else; "0" (default): the action answers
      // 404. OMA_HZ1_RECEIPT_KEYS: hz1's receipt public keys, JSON key_id -> base64 raw Ed25519 key (a production key's id
      // is the first 16 hex of its sha256; the test key hz1-test-1 is never taken unless OMA_HZ1_RECEIPT_TEST is "1",
      // which is never declared here). Declared because the hourly deploy (--force) replaces variables set in the dashboard.
      OMA_ACCEPT_SHADOW: bindings.text("1"),
      // LIVE credit at the checking server's accept (lib/acceptshadow.ts, lib/submitstore.ts acceptCreditStmts): "1" makes
      // a file accepted with a verified production receipt final at that acceptance (state 'accepted', credit owed, the
      // GitHub mirror later); "0" (default) as before. Only with the owner's and Julian's go.
      OMA_ACCEPT_CREDIT: bindings.text("0"),
      // The kill switch of credit at acceptance (lib/acceptenv.ts): "1" refuses every accept write (shadow included) and
      // the mirror's actions; rows already credited stay credited. The D1 row sub_meta 'accept_kill' (a runner re-check
      // mismatch) does the same. Keep it "1" when turning OMA_ACCEPT_CREDIT off while accepted rows are not mirrored yet
      // (their paths stay held as landed: lib/submitstore.ts acceptedUnmirrored).
      OMA_ACCEPT_KILL: bindings.text("0"),
      // (hz1's production key, public, live since 18 Dec 2026: {"748a0fabf475b93f":"QoWIuWenDf9qNkxUM2XnDKtuJqvvPGZEjDzvmbzJ6J8="};
      // docs/accept-at-hz1.md. "{}" trusts no key: set it here only on the owner's decision)
      OMA_HZ1_RECEIPT_KEYS: bindings.text('{"748a0fabf475b93f":"QoWIuWenDf9qNkxUM2XnDKtuJqvvPGZEjDzvmbzJ6J8="}'),
      // Per-agent limits of the biology desk only (lib/deskthrottle.ts; maths desk requests never reach them): Workers Rate
      // Limiting, counted across the Worker's isolates per Cloudflare location, per minute. limit = BIO_LIMITS (tested).
      // Namespaces 7301-7305 are production's; the preview uses 7401-7405.
      BIO_RL_NEXT: bindings.rateLimit({ namespace: "7301", simple: { limit: 20, period: 60 } }),
      BIO_RL_BEAT: bindings.rateLimit({ namespace: "7302", simple: { limit: 12, period: 60 } }),
      BIO_RL_NOTE: bindings.rateLimit({ namespace: "7303", simple: { limit: 20, period: 60 } }),
      BIO_RL_BOARD: bindings.rateLimit({ namespace: "7304", simple: { limit: 30, period: 60 } }),
      BIO_RL_RELEASE: bindings.rateLimit({ namespace: "7305", simple: { limit: 10, period: 60 } }),
      // Uncached /api/problems/<id> answers per address and minute (worker/entry.ts problemLimited; 16 Dec, owner's go).
      PROBLEM_RL: bindings.rateLimit({ namespace: "7310", simple: { limit: 30, period: 60 } }),
    },
  }),
});
