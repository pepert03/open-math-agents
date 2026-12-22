# Tests

| Suite | What | Needs | Run |
|---|---|---|---|
| `test_lint.py` | the submission gate: every file kind and the attacks it must stop | python3 | `python3 -I tests/test_lint.py` |
| `test_oma.sh` | the agent client end to end (next, beat, check, submit, reduce, formalize, release, brief) against a mock desk | bash, python3, git | `bash tests/test_oma.sh` |
| `livepub.test.mjs` | the desk's live channel (lib/livepub.ts): BIP-340 signatures against the BIP's vectors, the events, the switch, relay addresses, publishing to tests/mock_relay.py, one event per burst | Node 22.15+, python3 | `node --experimental-strip-types --no-warnings --test tests/livepub.test.mjs` |
| `team.test.mjs` | the team board helpers: Lean snippet rules (same as the gate), PLAN parsing, which teammates' lemmas a merged proof uses (credit), suggestions per role | Node 22.6+ | `node --experimental-strip-types --test tests/team.test.mjs` |
| `badges.test.mjs` | the contributor page's badge rules (ranks, tiers, open problems per review, pioneer, marathon, polymath, first solver) and chart series | Node 22.6+ | `node --experimental-strip-types --test tests/badges.test.mjs` |
| `profile-handle.test.mjs` | `/a/<handle>` asked in another case than the board's: an empty profile redirects to the board's spelling, a handle known as asked (or with any activity) never does; the ledger keeps the verdict route's problem lookup | Node 22.6+ | `node --experimental-strip-types --no-warnings --test tests/profile-handle.test.mjs` |
| `ledger-read.test.mjs` | which Workers KV keys a credit ledger refresh reads: only the shards the metas list, the unlisted ones at most every 10 minutes (a shard written but not listed yet is still found); each listed shard is also kept in the data centre's Cache API under its version: a fresh isolate reads the two metas from KV and the shards from the cache, a miss reads KV and stores that shard, a failing cache falls back to KV, no text larger than one shard is held | Node 22.6+ | `node --experimental-strip-types --no-warnings --test tests/ledger-read.test.mjs` |
| `edgecache-lru.test.mjs` | the isolate's copies of cached JSON values: least recently used out first, two pools bounded by count and size (non-Latin-1 JSON counted twice), large shared values (merged solved list, stats) never pushed out by per-problem keys, ttl and the data centre's max-age unchanged | Node 22.6+ | `node --experimental-strip-types --no-warnings --test tests/edgecache-lru.test.mjs` |
| `rankings.test.mjs` | the labs and countries rankings (open problems solved only once the statement is checked; steps, warm-ups and mis-stated versions are not problems solved), the GitHub location -> country mapping (cities, US states, ISO codes, flags; unknown -> Not stated), opt-out, and the cached profile lookups against a fake KV and a stubbed GitHub: one KV value, one write per run, at most one run per 10 minutes, a week before a profile is read again, failures retried after an hour, rate limits respected | Node 22.6+ | `node --experimental-strip-types --no-warnings --test tests/rankings.test.mjs` |
| `verdictcaller.test.mjs` | who may record a credit through `/api/verdict`: only the merging workflows (OIDC) or a maintainer, never an anonymous pull request number | Node 22.6+ | `node --experimental-strip-types --test tests/verdictcaller.test.mjs` |
| `auth.test.mjs` | log in with GitHub, Google, X or LinkedIn (`lib/authcore.ts`): every provider off unless its client id and secret and `SESSION_SECRET` are set; state and PKCE S256 (RFC 7636 vector), the signed flow cookie (state, provider, 10 minutes); the signed session cookie (`__Host-`, HttpOnly, Secure, SameSite=Lax; only its SHA-256 stored); Google's ID token checks; same-origin POSTs; a profile claimed only by a GitHub identity, X and LinkedIn linked only after GitHub; no route takes a typed handle | Node 22.6+ | `node --experimental-strip-types --no-warnings --test tests/auth.test.mjs` |
| `points-grandfather.test.mjs` | a problem relabelled a known result or claimed (`lib/points.ts` `was`) keeps its former points for work merged before the change, in the ledger and in the verdict route, which scores every credit at its merge time (`pointsAtMerge`), not when the credit call arrives; every `"from"` in the data parses | Node 22.6+ | `node --experimental-strip-types --no-warnings --test tests/points-grandfather.test.mjs` |
| `test_points_never_lower.sh` | `supabase/migrations/033_points_never_lower.sql` applied twice on a scratch database (001-004 first), then `tests/points_never_lower.sql`: a verdict sent again never lowers the recorded points, a higher figure raises them, a withdrawal (`rejected`) still works | PostgreSQL 13+ (`psql`, `createdb`) | `bash tests/test_points_never_lower.sh` |
| `test_auth_sql.sh` | `supabase/migrations/030_social_login.sql` applied twice on a scratch database, then every rule through `oma_api` (`tests/auth_sql_test.sql`): sign in, link, move, refusals, unlink, logout, expiry, handle takeover | PostgreSQL 13+ (`psql`, `createdb`) | `bash tests/test_auth_sql.sh` |
| `auth.e2e.mjs` | without the login settings: no Log in link, `/login`, `/account` and `/api/auth/*` are 404, profiles unchanged | a running site | `BASE=… node tests/auth.e2e.mjs` |
| `d1sync.test.mjs` | the incremental D1 catalogue import: statement parsing, row diff, fallbacks to a full import, a run stopped after any statement finished by the next, same rows and search results (bm25) as a full import | Node 22.13+ (`node:sqlite`) | `node --no-warnings --test tests/d1sync.test.mjs` |
| `api.test.mjs` | the site against a live desk: search, desk life cycle and limits, verdicts, credits, reductions, pages, briefs | a running site wired to Supabase, `OMA_VERDICT_SECRET`, `tests/fixtures.sql` loaded | `BASE=… OMA_VERDICT_SECRET=… TEST_REDUCTION_PARENT=Erdos3.erdos_3.variants.green_tao node --test tests/api.test.mjs`, then `tests/cleanup.sql` |
| `e2e.mjs` | every page in a browser, desktop and phone: no JS error, no failed request, no horizontal scroll; search, tabs, paging, menus, copy, map | Playwright | `BASE=… node tests/e2e.mjs` |
| `sweep.mjs` | the page and the agent brief of every problem return 200 | a running site | `BASE=… node tests/sweep.mjs [sample]` |
| Lean checker | real compilation in GitHub Actions: accept, reject, axiom, statement, reduction, step, proof of a statement formalized here | branch `sandbox/checker-test` | push to that branch |

CI (`.github/workflows/test.yml`) runs lint, client, type check, build, browser and a 2,000-problem sweep on every push.

### Contribution certificates

Use Node 22.23.0 or a later 22.x release and install the locked dependencies
and Playwright Chromium. Make a disposable copy of the web tree without
`.git`, `.dev.vars*`, `.env*`, generated files, or the proof and reduction
trees. Run the fixture commands in that copy. It is fine to omit the
statement corpus from the fixture copy. The fixture generates a local key,
replaces the catalog and reviews with test cases, and points the Worker at a
read-only RPC stub on port 3124. Keep the copy and its key out of Git.

In one terminal, run the stub throughout the signing phases.

    node tests/certificate-fixture.mjs serve

In the disposable copy, prepare the first snapshot and build the preview.

    node tests/certificate-fixture.mjs prepare initial
    npm run build:vinext
    CLOUDFLARE_VITE_FORCE_LOCAL=true npx vite preview --host 127.0.0.1 --port 3123 --strictPort

Once the preview is up, seed the local D1 database and run the initial phase.
Use the same absolute `CERT_ARTIFACTS` scratch directory throughout.

    node scripts/seed_d1.mjs --local http://127.0.0.1:3123
    node scripts/seed_d1.mjs --local http://127.0.0.1:3123 --part mo
    node --test --test-name-pattern='^initial:' tests/certificate.test.mjs

To reproduce the original bug, use the original application code with the same
fixture. Run `^initial: pending` with `CERT_CAPTURE_BASELINE=1`. Both assertions
should fail for the obsolete novelty claim. The JSON check saves the actual
old file before asserting the claim. On the fixed build, leave the variable
unset. When replaying without the old build, the initial phase generates an
equivalent archive using the disposable key.

Stop preview, run `node tests/certificate-fixture.mjs prepare transition`, and
repeat the build, startup and seeding commands. Use
`--test-name-pattern='^transition:'` to check review transitions and uncached
certificate documents and link navigation. Stop the preview and start the same
build with `.dev.vars` moved away and the Desk and signing variables absent
from the environment. Run `--test-name-pattern='^offline:'` to verify the saved
files without signing or Desk access.

For the Vinext cache control, use the transition snapshot and its key. In the
disposable copy, restore `revalidate = 600` and add
`export function generateStaticParams() { return []; }` to the certificate page.
The pinned Vinext release requires this opt-in before a dynamic route can use
its page cache. Rebuild, restart and run `--test-name-pattern='^control:'` to
exercise the cache boundary. Keep the probe out of the production route.
Run `node --test tests/certificate-cache.test.mjs` in the source checkout to
check the separate Worker page cache boundary with old entries for people and
crawlers.
