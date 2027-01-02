# Manyplug — notes for coding agents

Cloud MCP hub: AI clients (Claude, ChatGPT, Claude Code) connect once over OAuth and get tools for
every connected service *account* (several accounts per service). TypeScript, Node 26+, Hono,
Postgres + Drizzle, MCP SDK v2 (`@modelcontextprotocol/server`). The owner speaks Russian,
but the product targets an international, English-speaking audience: the website, dashboard and
admin default to English and Russian is a second locale picked with the language switch (RU/EN in
`src/web/i18n.ts`). Examples and visuals use international services and names. Repo docs
(README, `docs/`) stay in Russian for the owner; code and
comments are English.

## Principles

The owner's standing rule for the whole project: build every change so the project stays easy to
develop further. In practice:

- Extend through the existing seams (connectors via the SDK, `ConnectorResolver`, `HubTokenVerifier`,
  `BillingProvider` for payment providers and `Mailer` for the hub's own email (see `docs/BILLING.md`),
  `RateLimiter`, `buildCatalog` modes, `ErrorSink` / `HealthCheck` in `src/ops/`) instead of special
  cases in the hub or routes.
- Keep layers separate (`routes → mcp/oauth → hub → core → connectors`, see `docs/ARCHITECTURE.md`).
- Schema changes go through migrations; new behavior comes with tests; docs stay current (Russian).
  A migration must work with the previous release still running (deploys overlap): add now, drop or
  rename in a later release (`test/migrations-deploy-safe.test.ts`, docs/OPERATIONS.md «Деплой без простоя»).
- No quick hacks that will need rework later; if a shortcut is truly needed, say so in the PR.

## Commands

- `npm run dev` — run with reload (needs Postgres; `docker compose up -d db`)
- `npm run check` — lint (Biome) + typecheck (TypeScript 7) + tests (Vitest); CI runs it (plus build
  and `test:visual`) on every PR
- `npm run check:fast` — lint + typecheck + only the tests affected by changes since `origin/main`;
  run it before every PR, and `npm run check` when the change touches config, migrations or test setup
- `npm test` — integration tests need Postgres at `TEST_DATABASE_URL`
  (default `postgres://postgres@localhost:5432/manyplug_test`); files run in parallel, each Vitest
  worker on its own database (`manyplug_test_w1`, `_w2`…, created automatically, see `test/setup/`)
- `npm run test:visual` — every page in Chromium (light/dark, desktop/phone, EN/RU) against the layout
  rules in `test/visual/`; `VISUAL_SCREENSHOTS=<dir>` saves screenshots, `VISUAL_PAGES=<regex>` limits
  the pages, `VISUAL_BASELINE=<dir>` keeps only screenshots that changed (`changed.txt`), `-- pages`
  skips the live-update file. After a UI change run it on the affected pages before and after, and look
  at the changed screenshots (docs/TESTING.md)
- `npm run db:generate` — create a migration after editing `src/db/schema.ts`; commit `drizzle/`
- `npm run db:scale -- <url of an empty db>` — synthetic data for 1000 users, to EXPLAIN by hand.
  `test/perf/` fails on N+1 (statements per page grow with accounts), on a statement that reads a
  whole large table (pages, API, every background job) and on an unindexed foreign key; a new table
  that grows with use goes into `test/perf/scale-data.ts` (docs/TESTING.md, «Нагрузка на базу»)
- `npm run load:mcp -- <url of a scratch db>` — hundreds of AI apps on /mcp at once (OAuth, fake
  internet): p50/p99, Postgres pool, memory; `test/perf/mcp-load.test.ts` is its small guard
  (docs/TESTING.md, «Нагрузка на MCP»)
- `npm run test:mutation` — mutation testing (Stryker) of the security modules, by group
  (`MUTATION_GROUP=crypto|executor|catalog|security|tokens`); not in CI, report in `reports/mutation/`.
  A new module that decides access or keeps secrets goes into a group in `stryker.config.mjs`
  (docs/TESTING.md, «Мутационное тестирование»)
- `npm run cli -- help` — admin CLI

## Working on a token budget

Many threads work on this repo in parallel and tokens are the scarce resource. The same result,
fewer tokens:

- Start from this file and the map below; don't explore the tree with `ls -R`/broad reads. Docs are
  long (ARCHITECTURE.md is ~90 KB): `grep -n '^#' docs/X.md`, then read only the section you need.
- Files over ~1000 lines (`src/web/app.tsx`, `src/web/i18n/app.ts`, `src/db/schema.ts`, `src/hub/hub.ts`,
  `src/web/admin.tsx`, `src/web/styles/app.ts`…): grep for the symbol, then read with offset/limit.
  Don't re-read a file you just edited or a command output you already have.
- Trim command output: `npm ci --silent`, `… 2>&1 | tail -40`; when a test fails, rerun only that
  file (`npx vitest run test/x.test.ts -t 'name'`), not the suite. Locally run `check:fast`; the full
  suite and the full visual run happen in CI, so fix CI if it goes red instead of pre-running it all.
- Screenshots cost the most: look only at the ones in `changed.txt` (see `test:visual` above), a few
  variants at most (e.g. EN light desktop + RU dark phone); the layout rules cover the rest.
- Subagents and review loops only when the owner or a doc asks for them. A reviewer gets the diff and
  the rule it checks, not the whole repo; one round, a second only for real blockers.
- Generated files (`drizzle/meta`, `package-lock.json`, `src/web/seo/og-image-data.ts`,
  `src/web/brand-icons.ts`) are in `.ignore`, so searches skip them; change them only through their tools.

Map of `src/`: `routes/` HTTP (Hono) · `mcp/` MCP server · `oauth/` OAuth server · `hub/` catalog,
executor, call resolution · `core/` users, accounts, auth, teams, vaults · `connectors/` SDK + `builtin/` ·
`messaging/` + `gateway/` messengers · `db/` schema + listener · `web/` pages (`app.tsx` dashboard,
`admin*.tsx`, `site.tsx`/`landing.tsx`, `ui.tsx` components, `styles/`, `i18n/`, `seo/`) ·
`billing/` · `mail/` · `notices/` emails to owners, once per occasion · `analytics/` · `admin/` admin-panel data ·
`distribution/` AI-app directory listings · `growth/` ad campaign tags · `ops/` errors and health · `jobs/` background jobs ·
`security/` policies, confirmations, pending calls · `triggers/` rules on new messages, mail and calendar events, the user's own AI keys (docs/TRIGGERS.md) · `cli/` · `lib/` crypto, network, rate limits.

## Layout and rules

- `src/connectors/sdk.ts` is the connector API and must not import app code (nor may anything else
  under `src/connectors/`). Connectors do all I/O through `ctx.fetch` / `ctx.network` (hub network
  policy, test fixtures); REST services are best written as HTTP manifests. See `docs/CONNECTORS.md`.
  New service = `defineConnector({...})` in `src/connectors/builtin/`, registered in
  `src/connectors/index.ts`. Never add inputs named `account` or `fields` (reserved by the hub).
  Give write actions an explicit `risk`; shared interfaces live in `src/connectors/capabilities.ts`
  (see `docs/CONNECTORS.md`).
- Changing what the hub stores for a connector (config/credentials fields, OAuth scopes, action names
  or arguments) needs a `migrations` step, an old account in `test/connectors/legacy-accounts.ts` and
  `npm run connectors:lock`; `test/connectors/schema-versions.test.ts` fails otherwise (docs/CONNECTORS.md,
  «Версии схемы»).
- Every connector ships a setup guide (`ui.locales.{en,ru}.setup`) written to the standard in
  `docs/CONNECTORS.md` ("Стандарт инструкции"): time, what you need, one action per step with exact
  button names in `**bold**`, `fills` for each form field, common problems. `test/connectors/setup-guides.test.ts`
  enforces it; have someone without context read the guide before merging.
- Messengers (`docs/MESSENGERS.md`): connectors declare `messenger` and use `messengerActions`;
  storage, search, outbox and pacing live in `src/messaging/`; long-lived sessions run in the
  gateway process (`src/gateway/`, `node dist/gateway/index.js`) behind `SessionDriver`. Message
  content is always encrypted; external ids are stored only as keyed hashes.
- Web UI (`src/web/*.tsx` + `src/web/styles*`): every class on an element must be styled for that
  element and no `style` attributes (CSP drops them); `test/ui-contract.test.ts` enforces it. Fix a
  failure in the markup or CSS, never with an exception; scripts and tests use `data-*`/ids, not classes.
  Prefer the components in `src/web/ui.tsx` (`Tabs`, `CopyField`, `Meter`…) to hand-made class combos. See `docs/UI.md`.
- `src/hub/catalog.ts` decides what the AI sees; keep it a pure function and covered by tests.
- `src/hub/hub.ts` resolves calls; every connector call runs through the stage chain in
  `src/hub/executor.ts` (audit → switch → meter → quota → policy → risk → exposure → automation → confirm → approvals → limits → circuit →
  backoff → identity → idempotency → untrusted → shape → invoke). New cross-cutting rules are new stages, not code in `hub.ts`.
  Connectors throw `ConnectorError` for user-safe errors.
- Unexpected errors go through `services.ops.errors.capture()` (scrubbed, grouped, shown in the admin
  panel, optionally Sentry), never a bare `logger.error`; see `docs/OPERATIONS.md`.
- Analytics (`docs/ANALYTICS.md`): count product events with `services.analytics.track(name, key)`;
  page views are counted by middleware. Cookieless: never store IPs or user agents, only the daily
  visitor hash and aggregates; reports go in `AnalyticsReports` (`src/analytics/reports.ts`).
- `src/oauth/server.ts` is framework-free; HTTP lives in `src/routes/`.
- Secrets only via env vars. Credentials are encrypted with `SecretBox` (AAD = account id).
  Tokens are stored as SHA-256 hashes. Never log arguments, tokens or credentials.
  A new `*_encrypted` column goes into `SECRET_BOX_COLUMNS` / `DATA_KEY_COLUMNS` (`src/ops/key-rotation.ts`);
  keys for lasting hashes come from `DataKeys`, not `secrets.deriveKey` (rotation, docs/OPERATIONS.md).
- Imports use `.js` extensions (NodeNext). Validate external input with zod.
- Build and CI (`Dockerfile`, `.github/`, `.npmrc`, lockfile): actions pinned by SHA, images by digest,
  no install scripts, `persist-credentials: false`, no `${{ }}` inside `run:`, non-root read-only image;
  `test/supply-chain.test.ts` and zizmor enforce it (docs/ARCHITECTURE.md, «Цепочка поставки»).
- The product name lives in `src/brand.ts` (`BRAND.name` / `BRAND.slug`); use it in new strings and
  identifiers. The product was called AnyConnect until Nov 2026: crypto key-derivation labels, the
  migration lock and Render resource names keep that name on purpose (`LEGACY_SLUGS`).
- Tests: `test/helpers.ts` starts a real hub on a random port; `TestBrowser` walks login/consent.
  End-to-end connection tests live in `test/e2e/` (fake internet for service hosts, AI client
  profiles in `ai-clients.ts`); a new AI client is one entry in `AI_CLIENTS`. See `docs/TESTING.md`.
