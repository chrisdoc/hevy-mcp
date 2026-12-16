# Contributing to hevy-mcp

This guide covers repository setup, architecture, testing, Cloudflare Worker
development, and pull request expectations. Consumer installation and MCP client
configuration remain in [README.md](./README.md). Use the
[documentation index](./docs/index.md) for task-to-source navigation.

## Prerequisites

- Git
- [mise](https://mise.jdx.dev/) to install the pinned development tools

Keep three distinct Node policies in mind:

- Published compatibility is declared in
  [packages/node/package.json](./packages/node/package.json) and
  [packages/cli/package.json](./packages/cli/package.json), not inferred from
  the private root manifest.
- Development Node and pnpm versions are pinned in [mise.toml](./mise.toml).
- Required PR/main CI is defined in
  [.github/workflows/build-and-test.yml](./.github/workflows/build-and-test.yml).
  Newer-Node compatibility runs separately on a schedule or manual dispatch in
  [.github/workflows/node-compatibility.yml](./.github/workflows/node-compatibility.yml),
  not as a required PR matrix job. Its mise override keeps nested aliases on
  the compatibility runtime without changing development pins.

Consult those files for current versions and schedules rather than maintaining
second inventories here.

Use mise for development:

```bash
MISE_AUTO_INSTALL=false mise install
MISE_AUTO_INSTALL=false mise exec -- node --version
MISE_AUTO_INSTALL=false mise exec -- pnpm install
```

Do not silently change the published Node policy as part of unrelated work.
`MISE_AUTO_INSTALL=false` prevents implicit tool installs during execution;
install the tools declared in `mise.toml` explicitly first. If a pinned tool is
unavailable on your platform, report the blocker rather than substituting an
untracked version.

## Hevy API key and local environment

Copy the sample environment when you need to start the server or run live
tests:

```bash
cp .env.sample .env
```

Set your key only in `.env` or the process environment:

```dotenv
HEVY_API_KEY=your-hevy-api-key
```

- Never commit `.env` or a real API key.
- Never pass the key through CLI arguments, URLs, logs, fixtures, or screenshots.
- Deterministic unit, mocked MCP, contract, stdio, package, and performance
  lanes do not need a live key.
- `pnpm run test:live` requires `HEVY_API_KEY` and fails its preflight when the
  key is absent.

Live and pull-request credentials are intentionally separate. `test:pr` and
its deterministic lanes use fake credentials and do not contact Hevy, while
`test:live` and the live cases in `test:integration` use a real key from
`.env` or the process environment. The `test:live` preflight fails before
Vitest when the key is absent; it is not a skipped success. Neither command
sets or requires `HEVY_RUN_LIVE_WORKER_TESTS=1`; the Worker live HTTP lane is
separate and optional.

## Local development

Install, build, and start the production stdio executable:

```bash
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm run build
mise exec -- pnpm start
```

For watch mode:

```bash
mise exec -- pnpm run dev
```

The `start` and `dev` commands load `.env`. The `test:integration` and
`test:live` runners load `.env` when present, preserve explicit process
environment values, and fail closed for malformed or unreadable files. The
integration live suite skips when `HEVY_API_KEY` is unavailable, while
`test:live` fails before Vitest in that case. The Node entry point uses stdio by default: it
writes MCP JSON-RPC to stdout and diagnostics to stderr. It also supports local
Streamable HTTP when invoked with
`--transport http`, `--host`, and `--port`; HTTP clients connect to `/mcp`.
Use an MCP client or the inspector rather than typing protocol requests directly
into the terminal.

Useful inspection commands are:

```bash
mise exec -- pnpm run inspect
mise exec -- pnpm dlx @modelcontextprotocol/inspector@latest pnpm dlx hevy-mcp@latest
```

The inspector can require an environment with an MCP-capable browser/client and
may time out in restricted environments.

## Repository tooling

Repository-level executable scripts live under `scripts/`, grouped by purpose
when organized (for example, client generation is in `scripts/codegen/`, test
launchers in `scripts/testing/`, and token-budget measurement in
`scripts/metrics/`). Reusable tooling implementations live under `tools/`, while
`repository/` contains canonical machine-readable topology and control-plane
policy. Keep tool-specific configuration files at the repository root when
their consumers expect to discover them there.

## Test lanes

Use [docs/test-lanes.md](./docs/test-lanes.md) to choose a named test lane and
understand its ownership, runtime, credentials, and artifacts. The command
names are defined in `package.json`;
[repository/validation-lanes.json](./repository/validation-lanes.json) is the
machine-readable registry, checked by `pnpm run check:control-plane`.

Use `pnpm run test:unit` for deterministic unit feedback and the separate
`pnpm run test:live` lane only when a live Hevy canary is intended. The
required pull-request validation baseline is listed below.

## Required validation

Run these checks before opening a pull request:

```bash
MISE_AUTO_INSTALL=false mise exec -- pnpm run check
MISE_AUTO_INSTALL=false mise exec -- pnpm run check:types
MISE_AUTO_INSTALL=false mise exec -- pnpm run build
MISE_AUTO_INSTALL=false mise exec -- pnpm run test:pr
MISE_AUTO_INSTALL=false mise exec -- pnpm run test:performance
MISE_AUTO_INSTALL=false mise exec -- pnpm run check:changeset
MISE_AUTO_INSTALL=false mise exec -- pnpm run check:boundaries
```

Also run the narrow checks related to your change. In particular:

- Run `pnpm run test:stdio` after changes to process lifecycle, stdio transport,
  diagnostics, or the MCP TypeScript SDK.
- Run `pnpm run test:pack` after package entry point, binary, manifest, or
  published-file changes.
- Run `pnpm run test:cli:safe` after CLI argument, validation, or output
  changes. It is a manual helper, not a PR lane: deterministic with a fake
  key by default, with bounded read-only live checks behind
  `HEVY_RUN_CLI_SAFE_LIVE=1`. It never runs a valid mutation with `--yes`.
- Run `pnpm run check:server-manifest` after server metadata changes.
- Run `pnpm run measure:tokens` when tool descriptions or schemas materially
  change; see [docs/token-cost-tracking.md](./docs/token-cost-tracking.md).
- Run `pnpm run test:live` only when a real Hevy API canary is appropriate and a
  safe credential is available.

`pnpm run check` validates OpenAPI and generated-client consistency, runs
oxlint and oxfmt in check mode, then checks duplication and Knip findings.
[package.json](./package.json) owns the exact composition and order. The project uses the Oxc tools for fast, consistent type-aware
linting and formatting. Fix reported code warnings rather than assuming they
are harmless. Use `pnpm run check:fix` for automated fixes, then inspect the
resulting diff. Git hooks run the same tools for pre-commit validation. Note that
`stage_fixed` folds hook fixes into your commit: the committed content may
differ by formatting bytes from what you staged, so run `git show` after
committing when that matters.

Git hooks are managed by [Lefthook](https://lefthook.dev), replacing the former
hk setup. The `lefthook.yml` configuration runs formatting and unit tests on
pre-commit, commit message linting on commit-msg, and changeset plus PR
validation checks on pre-push. Lefthook is installed through mise. After
`mise install`, enable the repository's hooks once per clone with
`mise exec -- lefthook install`.
CI runs the npm validation scripts directly.

## Generated API client

The Hevy API client, types, and schemas under
`packages/hevy-client/src/generated/` are generated by Kubb. Never edit files
in that directory manually. Generated API functions and `.kubb`
internals are private; consumers use the curated client package barrels.

To regenerate from the checked-in specification (no upstream refresh):

```bash
mise exec -- pnpm run build:client
mise exec -- pnpm run check:openapi
mise exec -- pnpm run check:generated
```

Only when intentionally updating the upstream API contract, fetch first:

```bash
mise exec -- pnpm run openapi
mise exec -- pnpm run build:client
```

`pnpm run openapi` fetches the upstream Hevy specification from
<https://developers.hevy.com/openapi.json> (published by the
[Hevy developer docs](https://developers.hevy.com/docs)) and can fail with
`ENOTFOUND developers.hevy.com` in sandboxed environments. If
`openapi-spec.json` changes, regenerate the client and review the complete
generated diff. Do not patch generated TypeScript errors by hand.

Known upstream schema corrections belong in `scripts/codegen/openapi-spec.js`, so a
future refresh reapplies them before the spec is written. Run
`pnpm run check:openapi` to verify the repository-owned compatibility invariants
before committing a refreshed spec.

The Node package and Worker ship bundled compositions of Core and the Hevy
client. The CLI bundles the Hevy client and Operations directly, without a Core
dependency. Changesets for shared packages must include every affected shipped
consumer; the package-changeset check enforces the topology's transitive
release propagation described below.

## Runtime architecture boundaries

`packages/core` constructs the tools, prompts, resources, and MCP runtime used by
both runtimes. `packages/hevy-client` owns the native-fetch Hevy client:

- `packages/node` is Node-only. Keep process lifecycle, Node built-ins, stdio
  transport, telemetry, and stdio observability there.
- `packages/worker` is the Cloudflare Worker Streamable HTTP and OAuth entry
  point. It must not import Node-only code.
- `packages/cli` is the public Node.js command-line client. It bundles the
  runtime-neutral client and operations, but does not depend on MCP Core or
  either runtime adapter.
- `packages/operations`, `packages/core`, and `packages/hevy-client` must
  remain safe in both Node.js and Cloudflare Workers.

Three systems enforce boundaries; each owns a different axis:

- `repository/topology.json` declares the package allowlists (which workspace
  may import which subpath, e.g. core may use `@hevy-mcp/hevy-client` but not
  its `/internal` seam).
- `scripts/check-package-boundaries.mjs` enforces those allowlists plus the
  built-in/dynamic-import bans (`pnpm run check:boundaries`).
- `.dependency-cruiser.cjs` enforces structural direction (no cycles,
  neutral packages never depend on adapters).

When topology forces duplication (e.g. an Effect helper needed on both sides
of a forbidden seam), do not work around the boundary: keep the copies
textually identical and cite the rule in a comment at each copy.

- The Node and Worker adapters consume the Hevy client and Core; Core consumes
  the client and Operations. The CLI consumes the client and Operations
  directly, with no Core dependency. Node and Worker must not import one another.

`packages/node/src/utils/stdio-observability.ts` instruments private MCP SDK
stdio fields such as `_ondata` and `_readBuffer`. After every
`MCP TypeScript SDK` upgrade,
run the complete stdio observability suite (`pnpm run test:stdio`) and inspect
the SDK compatibility assumptions before merging.

### Effect control structure

Effect owns retry schedules, timeout budgets, and interruption in the shared
Hevy client. Runtime resources follow three nested scopes:

```text
process Scope → server Scope → request Scope
```

The Node process Scope owns telemetry, signal handlers, and transport
shutdown. Core's server Scope owns the MCP runtime and shared template cache.
Each tool or resource request gets its own deadline and MCP request signal,
which interrupts the underlying request Effect. Existing Promise façades remain
the supported API, including `createHevyMcpServer`, `createNodeMcpServer`,
`runStdioServer` / `runServer`, `HevyClient` methods, operation `.execute()`,
and CLI `execute` / `runCli`.

This does not make every adapter Effect-wide. Worker OAuth, bindings, and
request handling remain Promise-based apart from the validation-cache retry.
Zod remains the MCP input/output contract, `config.ts` and `arguments.ts`
remain throwing parsers, and generated Kubb API functions and `.kubb`
internals are private.

## Cloudflare Worker development

The Worker exposes stateless Streamable HTTP at `POST /mcp` and a public
liveness probe at `GET /health`. The health response contains only the service
status. It does not validate a Hevy account. MCP requests accept the caller's
Hevy key per request:

```http
Authorization: Bearer YOUR_HEVY_API_KEY
```

It does not use a shared Worker `HEVY_API_KEY` secret and does not expose a
legacy SSE/GET stream. Each request gets a fresh MCP server, transport, Hevy
client, and exercise-template cache.

Use the repository scripts for local development, bundle validation, and
deployment:

```bash
MISE_AUTO_INSTALL=false mise exec -- pnpm run worker:dev
MISE_AUTO_INSTALL=false mise exec -- pnpm run worker:dry-run
MISE_AUTO_INSTALL=false mise exec -- npx nx run repository:worker:deploy
```

`worker:deploy` requires an authenticated Cloudflare environment and
is a production-affecting operation. Prefer `worker:dry-run` for local bundle
verification unless deployment is explicitly intended.

Worker API-key validation retries can use the optional
`HEVY_VALIDATION_RETRY_DELAYS_MS` environment variable. Set it to a comma-separated
sequence of non-negative integer delays in milliseconds, such as `300,600`.
When the variable is unset, empty, or invalid, the Worker uses the default
`300,600` schedule. The deterministic HTTP test harness binds the shorter
`1,2` schedule through its isolated local configuration.

`packages/worker/cloudflare.config.ts` is the Worker configuration used by
Cloudflare's `cf` CLI, with typed helpers from `@cloudflare/config`. The root
`cloudflare.config.ts` re-exports it for repository tooling. Worker commands
run from `packages/worker` because `cf` does not support application detection
at the root of this workspace. Select the configuration mode with `--mode`;
without a mode or deployment values, it defaults to a `workers.dev`
development Worker.

The Worker workspace uses `@cloudflare/vite-plugin` with Vite for local
development and builds. `cf dev` and `cf build` select that backend, which
emits the Cloudflare Build Output consumed by `cf deploy`; `worker:dry-run`
builds first, then runs a deployment dry run against that output. The Workerd
Vitest lane uses `cloudflareTest` from `@cloudflare/vitest-plugin` in
[vitest.workers.config.ts](./vitest.workers.config.ts). Its
`experimental.newConfig` option loads `packages/worker/cloudflare.config.ts`,
so Worker tests and local development use the same typed Worker settings.

The deterministic HTTP test starts `cf dev` with an isolated persistence
directory and dynamically allocated host, Worker port, and inspector port. Its
child process sets `HEVY_WORKER_TEST_MODE=true`,
`HEVY_API_BASE_URL`, and `HEVY_VALIDATION_RETRY_DELAYS_MS`; the typed config
only binds the fake Hevy endpoint and retry schedule when that test marker is
present. It also sets `HEVY_WORKER_PERSIST_DIR`,
`HEVY_WORKER_DEV_HOST`, `HEVY_WORKER_DEV_PORT`, and
`HEVY_WORKER_INSPECTOR_PORT` for the local harness.

The root and Worker workspace no longer declare Wrangler directly. Wrangler
remains in the lockfile as a transitive dependency of Cloudflare's Vite and
Vitest plugins.

The GitHub `production` and `preview` Environments provide the account-owned
deployment settings; they are not committed to this repository. Configure
these values in each GitHub Environment:

- Variable `CLOUDFLARE_WORKER_NAME`: the Worker name. Use a preview Worker name
  that matches the preview URL prefix expected by the workflow.
- Secret `CLOUDFLARE_OAUTH_KV_NAMESPACE_ID`: the KV namespace ID bound as
  `OAUTH_KV`.
- Production-only variable `CLOUDFLARE_WORKER_ROUTE`: the custom-domain
  hostname or route pattern. Preview deployments intentionally leave routes
  unset because they use PR version aliases.
- Production-only variable `CLOUDFLARE_OAUTH_RESOURCE`: the full canonical
  MCP resource URL, including `/mcp`. Leave it unset to use this repository's
  production URL; forks should set their own deployment URL.
- Optional variable `CLOUDFLARE_OTEL_LOGS_DESTINATIONS`: comma-separated
  Cloudflare Workers Observability log destination names.
- Optional variable `CLOUDFLARE_OTEL_TRACES_DESTINATIONS`: comma-separated
  Cloudflare Workers Observability trace destination names.

The workflows pass these values to `packages/worker/cloudflare.config.ts`.
Namespace IDs and domains therefore do not need to be hardcoded in the config.

`worker:deploy` runs `cf deploy --mode production` in `packages/worker`. In CI,
the TypeScript config supplies the production Worker's name, domain, and KV
binding. `worker:dev` and `worker:dry-run` use development defaults. Vite's
Cloudflare Build Output is written to
`packages/worker/.cloudflare/output/v0`; the bundle check scans that output for
unresolved private workspace imports.

PR previews use `cf workers versions create --mode preview --preview-alias`
and activate the uploaded version with `cf workers deployments create` at
100% traffic. Bootstrap and cleanup set `CLOUDFLARE_PREVIEW_INERT=true` to use
an inert 404 entrypoint. Preview uploads preserve dashboard variables and
secrets through `unsafe.metadata.keep_bindings`. The beta upload path still
writes Wrangler-compatible NDJSON via `WRANGLER_OUTPUT_FILE_PATH`; the workflow
uses its `version_id` and `preview_alias_url`, rather than parsing console logs.

Self-hosters can add account-owned settings to their own environment block or
fork configuration:

- To enable OAuth, create a KV namespace and bind its ID with the binding name
  `OAUTH_KV`.
- Set `CLOUDFLARE_OAUTH_RESOURCE` to the full canonical MCP endpoint, including
  `/mcp` (for example, `https://mcp.example.com/mcp`). OAuth clients use this
  value as the token audience. The default is this repository's production URL.
- Add `routes` or a custom domain only if the hostname belongs to your account;
  the portable default uses `workers.dev` instead.
- Add observability destination names through the optional
  `CLOUDFLARE_OTEL_LOGS_DESTINATIONS` and
  `CLOUDFLARE_OTEL_TRACES_DESTINATIONS` variables only if they exist in your
  account. For the maintainer environment, set these to `otel-logs` and
  `otel`; self-hosters can omit or replace them.

### Hevy OAuth app

With `OAUTH_KV` bound, the Worker signs users in with
[Hevy OAuth](https://developers.hevy.com/authentication) when both Worker
secrets are set:

- `HEVY_OAUTH_CLIENT_ID` and `HEVY_OAUTH_CLIENT_SECRET`: the client ID and
  secret of a Hevy OAuth app from [developers.hevy.com/apps](https://developers.hevy.com/apps).
  Register `<worker origin>/oauth/callback` as a redirect URI, for example
  `https://mcp.hevy-mcp.dev/oauth/callback`. Hevy fixes scopes per app; the
  MCP tools need `modify-workout`, `modify-routine`, `modify-exercise`,
  `modify-body-measurement`, and `read-profile`.

Without them, `/authorize` keeps asking for a Hevy API key. Setting only one
fails closed with a configuration error. PR preview URLs change per PR, so
Hevy OAuth works on a preview only when its callback URL is registered.

The maintainer's credentials live in 1Password and load through
[varlock](https://varlock.dev) from
[packages/worker/.env.schema](./packages/worker/.env.schema). Only these two
scripts load that schema, so other commands, tests, and CI need no 1Password:

```bash
MISE_AUTO_INSTALL=false mise exec -- pnpm run worker:dev:oauth
MISE_AUTO_INSTALL=false mise exec -- pnpm run worker:oauth-secrets:push
```

`worker:dev:oauth` runs `cf dev` with the credentials in its environment; the
development config then declares them as Worker secrets. A
`packages/worker/.dev.vars` file takes precedence over the environment for
secrets, so put the OAuth values there too or remove the file while using this
script. Register `http://127.0.0.1:8787/oauth/callback` in the Hevy app for
local sign-in.

Production deploys upload both secrets from the `production` GitHub
Environment secrets `HEVY_OAUTH_CLIENT_ID` and `HEVY_OAUTH_CLIENT_SECRET`
(see the release workflow). With neither set, the deploy skips the step and
`/authorize` keeps the API-key form; with only one set, the deploy fails.

`worker:oauth-secrets:push` uploads both secrets by hand to the Worker named by
`CLOUDFLARE_WORKER_NAME` with `cf workers secrets update`, passing each value
on stdin rather than as a command-line argument. It changes a live Worker.
Forks can also set the secrets in the Cloudflare dashboard.

Cross-origin MCP browser requests must send an exact origin from the Worker's
allowlist; same-origin requests and requests without `Origin` are accepted.
[`DEFAULT_ALLOWED_ORIGINS` and `validateOrigin` in worker-http-helpers.ts](./packages/worker/src/worker-http-helpers.ts)
own the current list and exceptions. OAuth-enabled `POST /authorize` also
accepts the opaque `Origin: null` for sandboxed consent forms; this exception
never applies to `/mcp`.

Self-hosted deployments can replace this list with the optional
comma-separated Worker variable:

```text
MCP_ALLOWED_ORIGINS=https://app.example.com,https://admin.example.com
```

Local development can disable Origin validation for browser tools such as MCP
Inspector by copying `.dev.vars.example` to `.dev.vars`. The dedicated PR
preview Worker also sets `MCP_DISABLE_ORIGIN_CHECK=true` because preview URLs
are dynamic. Do not set this variable on production Workers; it disables the
Origin allowlist while still reflecting CORS headers for the requesting origin.

Wildcards are unsupported. Other cross-origin requests with an unmatched
`Origin` receive `403`. Test both origin and bearer-auth behavior when changing
Worker request handling.

### Optional OAuth layer for remote MCP clients

Clients that cannot send a fixed `Authorization` header (for example Claude.ai
custom connectors) can use OAuth 2.1 instead. The layer is opt-in per
deployment: create a KV namespace and bind it as `OAUTH_KV` in the relevant
Cloudflare configuration. For example, a fork can provide the namespace ID through
`CLOUDFLARE_OAUTH_KV_NAMESPACE_ID`:

```bash
pnpm --dir packages/worker exec cf kv namespaces create --title OAUTH_KV
```

```jsonc
CLOUDFLARE_OAUTH_KV_NAMESPACE_ID=<namespace-id>
```

With the binding present, `packages/worker/src/worker-oauth.ts` (backed by
`@cloudflare/workers-oauth-provider`) additionally serves:

- `/.well-known/oauth-authorization-server` and
  `/.well-known/oauth-protected-resource` discovery metadata
- `/register` (RFC 7591 dynamic client registration)
- `/token` (authorization code + PKCE and refresh-token grants)
- `/authorize` (a form that validates the submitted Hevy API key against Hevy
  and stores it encrypted inside the OAuth grant)

Bearer values matching the OAuth access-token shape (`userId:grantId:secret`)
are routed to the OAuth layer; Hevy API keys never contain a colon, so they
keep using the direct path. With OAuth enabled, unauthenticated `POST /mcp`
requests receive the RFC 9728 challenge (`WWW-Authenticate` with
`resource_metadata`) instead of the bare `Bearer` challenge so OAuth clients
can discover the flow. Without the `OAUTH_KV` binding, Worker behavior is
unchanged.

Internal pull requests receive preview Worker deployments through
`.github/workflows/deploy-worker.yml`. Fork pull requests do not receive
deployment credentials. Production deployment remains gated by the repository's
trusted release workflow: the Changesets workflow deploys only after it has
published a release. A successful `main` build or a Version Packages PR
creation does not deploy the production Worker.

PR previews use a dedicated non-production OAuth KV namespace, so preview
grants never share production OAuth state.

## Git and pull requests

1. Create a feature branch from the current `origin/main`. Never commit or push
   directly to `main`.
2. Keep the change focused and include tests or documentation for behavior
   changes.
3. Use Conventional Commit messages such as `feat:`, `fix:`, `docs:`, `test:`,
   `refactor:`, `build:`, `ci:`, `chore:`, or `style:`.
4. Include a Changesets file in every pull request that changes source,
   dependencies, documentation, CI, tests, or internal behavior.
5. Run the required validation and describe noteworthy limitations in the pull
   request.

The root is a private repository orchestrator; runtime/package code and manifests
are under `packages/*`. Changeset eligibility is determined by the changed content,
not its Conventional Commit type. Files under `packages/*`, runtime-visible behavior
changes, workspace package dependency changes, and explicit release triggers such as
`cloudflare.config.ts` **must** use a non-empty bump Changeset naming every affected
package:

```bash
npx changeset
```

Choose `patch`, `minor`, or `major` based on the release impact. An empty
Changeset is allowed only when the entire PR is no-release/internal-only and
changes no workspace package or explicit release trigger; it cannot accompany a
release-triggering change. Docs, CI, repository-only tests/tooling, and chores may
qualify only when they meet those conditions:

```bash
npx changeset --empty
```

Runtime changes in the private workspaces should use a patch changeset for the
affected package: `@hevy-mcp/hevy-client`, `@hevy-mcp/core`, or
`@hevy-mcp/worker`. These packages are versioned for internal release and
deployment tracking, but remain private and are never published to npm:

```md
---
"@hevy-mcp/core": patch
---

Describe the internal runtime change here.
```

[repository/topology.json](./repository/topology.json) owns the release
propagation graph (`release.bundles`) and explicit root release triggers
(`release.triggers`). Start with every changed workspace, then follow consumer
edges transitively; include each affected package at least once with at least a
patch bump. Larger bumps depend on that package's own impact. Use workspace
names from that file rather than copying a release matrix into documentation.
`check:changeset` enforces this propagation.

Do not couple unrelated package versions. Core, the Hevy client, and Worker
remain private. Changesets version them for internal release/deployment
identity but do not create npm tags for them because
`privatePackages.tag=false`. The public Node and CLI packages publish normally.

Changing either `cloudflare.config.ts` or
`packages/worker/cloudflare.config.ts` requires a Worker changeset because both
participate in production Worker configuration.
Production Worker deployment occurs only when a Changesets version commit
changes `packages/worker/package.json`. Public Node- or CLI-only releases do not
deploy the Worker; Worker-only private releases still do.

Validate the branch against `origin/main` by default:

```bash
pnpm run check:changeset
```

For local validation of a stacked PR, set `CHANGESET_BASE_REF` to the branch's
actual target (a local branch or remote-tracking ref), so only that layer's
changes are checked:

```bash
CHANGESET_BASE_REF=docs/issue-1173-contributor-guidance pnpm run check:changeset
```

Pull-request CI supplies the base ref automatically from the PR target.

CI also checks that every changed workspace directory has a changeset naming
that same package, then applies the transitive composition matrix. For example,
changes under `packages/cli` require only `@chrisdoc/hevy-cli`, while changes
under `packages/core` additionally require every shipped core consumer.

The automated `changeset-release/main` "Version Packages" pull request should
be merged on the routine release cadence (weekly by default), not for every
individual change. Security fixes and high-impact user-facing bugs may use an
urgent release outside that cadence.

## Automated-agent guidance

[AGENTS.md](./AGENTS.md) contains additional repository instructions for
automated coding agents, including tool-specific workflows. Human contributors
should follow this contributor guide and are not required to use agent-only
tools.
