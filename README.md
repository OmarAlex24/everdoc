# Groundtruth

[![CI](https://github.com/OmarAlex24/groundtruth/actions/workflows/ci.yml/badge.svg)](https://github.com/OmarAlex24/groundtruth/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Architecture docs that cannot lie, because they are compiled from the code.**

Groundtruth (`grt`) statically analyzes a repository and regenerates its architecture documentation on every commit, tag, or nightly. No LLM sits in the loop: every box, arrow, flag, and type you see is traced back to a line of source with a permalink.

**See it live**, with both atlases redeployed by a scheduled workflow whenever upstream changes:

| Showcase | Repository | Stack | Channels | Config |
| --- | --- | --- | --- | --- |
| [**T3 Code Atlas**](https://omaralex24.github.io/t3code-atlas/) | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) | TypeScript/Effect monorepo | `stable` vs `nightly` | [34 lines](https://github.com/OmarAlex24/t3code-atlas/blob/main/groundtruth.config.ts) |
| [**Klav Atlas**](https://omaralex24.github.io/klav-atlas/) | [OmarAlex24/klav](https://github.com/OmarAlex24/klav) | Rust + TypeScript + Swift polyglot monorepo | `stable` vs `main` | [38 lines](https://github.com/OmarAlex24/klav-atlas/blob/main/groundtruth.config.ts) |

```
source code ──► extractors ──► facts ──► canonical IR snapshot ──► renderers
 (any commit)   (zero-LLM,      (atomic,    (versioned, hashed,      ├─ architecture maps
                 plugin API)     dedup'd)    validated JSON)          ├─ step-through flows
                                                                       ├─ reference (CLI, env, RPC, IPC, MCP, routes…)
                                                                       ├─ stable ⇄ nightly structural diffs
                                                                       ├─ llms.txt + Markdown mirror
                                                                       └─ MCP server
```

## Why

Hand-written architecture docs rot the week they are written. LLM-written docs are plausible, expensive, and occasionally invented. Groundtruth takes a third path:

- **Zero-LLM by default.** Static analysis only. Same commit in, byte-identical snapshot out.
- **One canonical IR.** Workspaces, graph, flows, reference entities, docs, and history live in a single, schema-versioned, content-hashed JSON snapshot. Every output is a pure function of it.
- **Diffs are structural, not textual.** Compare `stable` against `nightly` and get "the `t3 update` command gained a required `--github-token` flag", grouped by subsystem and linked to the PR, instead of a wall of changed lines.
- **Docs drift detection.** Hand-written Markdown is indexed and checked against the code: broken links, removed entities, stale signatures.
- **Generic.** Nothing is hard-coded for a framework or a repository. Extractors are small plugins; most are declarative call-site `sinks` with no AST code at all.
- **Polyglot.** TypeScript/JavaScript, Rust/Cargo, and Swift workspaces in one repository, wired across languages (HTTP, WASM, FFI).
- **Machine-readable.** Ships `llms.txt`, a Markdown twin of every page, and an MCP server, so agents get the same ground truth humans do.
- **Surgical LLM, optional.** `llm: { mode: "surgical" }` adds a few content-hash-cached prose summaries on top ([below](#ai-summaries-optional)). Structure is never model-derived, and unchanged code costs zero tokens.

## Quick start

Requires Node.js 22+, pnpm 10, and git.

```sh
git clone https://github.com/OmarAlex24/groundtruth && cd groundtruth
pnpm install && pnpm build
alias grt="node $PWD/packages/cli/bin/grt.js"

cd ../your-repo                    # with a groundtruth.config.ts (below)
grt build --out dist               # extract every channel, diff, render the site
grt serve --dir dist               # http://127.0.0.1:4321 (MCP at /mcp)
```

`grt build` reads the repository named in the config through a blobless mirror in `.gt/` (every branch and tag, commits and trees only; the analyzed files' blobs arrive in one batched fetch); pass `--local-repo <dir>` to read a local clone instead (it is never modified).

## Configure in ~30 lines

```ts
// groundtruth.config.ts
import { defineConfig } from "@groundtruth/sdk";

export default defineConfig({
  repo: { url: "https://github.com/acme/app" },
  site: { title: "Acme Atlas", baseUrl: "https://acme.github.io/atlas" },
  channels: {
    stable: { tag: /^v\d+\.\d+\.\d+$/ },
    nightly: { branch: "main" },
  },
  compare: [{ base: "stable", head: "nightly" }],
  groups: {
    clients: ["apps/web", "apps/desktop"],
    backend: ["apps/server", "packages/*"],
  },
  subsystems: { from: "commit-scope" },
  flows: { maxKeyFlows: 10 },
  llm: { mode: "off" },
});
```

## Benchmark: T3 Code

`grt build` on [pingdotgg/t3code](https://github.com/pingdotgg/t3code), with the [t3code-atlas config](https://github.com/OmarAlex24/t3code-atlas/blob/main/groundtruth.config.ts): `stable` = `v0.1.13`, `nightly` = `v0.1.14-nightly.20261204.5734`. Measured on an 8-vCPU AMD EPYC VM (16 GB RAM, Node 24, git 2.43), 2026-12-04.

| | Cold (empty `.gt/`) | Warm (same commits) |
| --- | --- | --- |
| Clone + extract both channels + diff | 62.1 s | 22.5 s |
| Modules parsed | 7,484 (stable reuses 3,018 of nightly's) | 0 (every module from the fact cache) |
| Render the site (Astro) | 12.5 s | 11.7 s |
| **Total wall clock** | **76 s** | **36 s** |
| Peak memory | 1.5 GB | 1.4 GB |

| What it found | stable | nightly |
| --- | --- | --- |
| Tracked files / analyzed modules | 33,623 / 5,206 | 34,186 / 5,303 |
| Workspaces | 42 | 43 |
| Reference entities (RPC, HTTP, IPC, MCP, CLI, env, routes, schemas…) | 5,369 | 5,457 |
| Flows | 745 | 760 |

- **Diff** `stable...nightly`: 2,472 commits in range, 598 field-level entity changes (26 breaking, 403 notable, 169 patch), 131 commits cited as evidence.
- **Output:** 1,825 files (89 MB): 897 HTML pages, 886 `.md` siblings, `llms.txt` (18 KB), `llms-full.txt` (150 KB / 166 KB), two 6.4 MB snapshots.
- **Deterministic:** snapshots from the cached run and a `--no-cache` run are byte-identical.

Per-file analysis is cached by git blob SHA (`.gt/cache/facts/<packHash>/<blobSha>.json`), so a new nightly only re-parses the files that changed, and channels share their cache.

## CLI

```sh
grt resolve --config groundtruth.config.ts --print-key          # channels → commits → cache key (refs.lock.json)
grt extract --config groundtruth.config.ts --out .gt/out         # one snapshot.json per channel (+ compare diffs)
grt extract --local-repo ../app --channel stable                 # read a local clone (never modified)
grt doctor .gt/out/stable/snapshot.json                          # validation + coverage report
grt diff .gt/out/stable/snapshot.json .gt/out/nightly/snapshot.json --repo ../app --markdown diff.md
grt llms --dir .gt/out --site-url https://example.com/atlas       # llms.txt, <channel>/llms-full.txt, <channel>/**/*.md
grt mcp --dir .gt/out                                            # MCP over stdio (or --remote https://example.com/atlas)
grt build --config groundtruth.config.ts --out dist              # extract + diff + llms + (optional) summaries + static site
grt summarize --dry-run                                          # summary slots, cache hits, estimated tokens (no calls)
grt build --config groundtruth.config.ts --base /atlas/ --out dist   # site served from a sub-path (GitHub Pages)
grt build --skip-extract --data-dir .gt/out --out dist           # render existing snapshots only
grt serve --dir dist --base /atlas/ --port 4321                  # site + MCP at http://127.0.0.1:4321/atlas/mcp
grt serve --dir dist --require-auth                              # token in $GROUNDTRUTH_TOKEN: Bearer or browser sign-in
grt mcp --remote https://atlas.acme.dev --token-env GROUNDTRUTH_TOKEN   # MCP over stdio from a protected site
grt pr-check --base origin/main --head HEAD --fail-on-breaking   # structural PR report (sticky comment), exit 2 on policy
grt capture --config groundtruth.config.ts                       # screenshot visual flows with Playwright (optional peer)
```

For every `compare` pair whose channels were extracted, `grt extract` writes `compare/<base>...<head>/diff.json`
(`--skip-diff` to opt out). Diffs cite commits from the full `base..head` git range: a commit is linked to an
entity change when its patch mentions the entity (or a changed field) in the entity's file.

Severity rules: inputs (RPC/HTTP/IPC/MCP inputs, CLI flags, env vars) are contravariant, so a new required field,
a narrowed type, or a removed flag is **breaking** and a new optional field is **notable**; outputs are covariant,
so a lost field or widened type is **breaking** and a new union member is **notable**. Removing a public entity is
breaking, adding one is notable, and changes in tests, tooling, or schemas alone are capped.

## Static site

`grt build` renders every channel and compare pair into a static site (Astro + React islands). Everything on it
comes from `groundtruth.json`, `<channel>/snapshot.json`, and `compare/<a>...<b>/diff.json`.

| Route | What it shows |
| --- | --- |
| `/{channel}` | System diagram, counts with deltas, a "Start here" reading order, top changes since the base channel, key flows |
| `/{channel}/architecture`, `/architecture/<workspace>` | System, workspace, and package diagrams; edge inspector; workspace roles, dependencies, owned entities, blast radius, README |
| `/{channel}/insights` | Bug hotspots (files, workspaces, entities; fixes, reverts, fix-of-fix follow-ups, PRs), hidden co-change coupling, orphan contracts, layer violations |
| `/{channel}/rules` | Suggested engineering rules by category with evidence, and one-click `AGENTS.md`, `SKILL.md`, and `.cursor/rules` exports |
| `/{channel}/walkthroughs/<flow>` | Screenshot storyboards (light/dark, `←`/`→`, filmstrip, zoom, stable vs nightly side by side) |
| `/{channel}/flows`, `/flows/<flow>` | Ranked, filterable flows with a complete/partial legend; step-through sequence diagrams (`←`/`→`) with source permalinks |
| `/{channel}/reference/...` | CLI; env grouped by name prefix or owner (runtime vs build-time, required); RPC and HTTP by namespace (with blast radius); IPC; MCP; UI routes; processes by workspace; schemas by workspace |
| `/{channel}/guides/<doc>` | Repository Markdown rendered with Shiki, with a fresh/stale/broken drift banner |
| `/{channel}/changes`, `/{channel}/about/coverage` | Releases and commits by subsystem; extractor coverage, pairing, and diagnostics |
| `/compare/<base>...<head>` | Structural diff explorer (severity, kind, subsystem, text), graph and doc drift, release notes |

<kbd>⌘K</kbd> searches the channel; <kbd>c</kbd> switches channel and keeps the page. Every page with a Markdown
counterpart has a sibling `.md` (`/stable/architecture.md`), and the build copies `llms.txt`, `llms-full.txt`,
snapshots, and diffs next to the pages.

**Insights and rules** are computed at extraction, with no model: hotspots and co-change pairs from the last
2,000 non-merge commits (fix and revert subjects, fixes within 48 hours of an earlier fix, pairs changed together in
at least 3 commits with ≥ 50% confidence, flagged hidden when no import connects them), orphan contracts and layer
violations from the IR, and a 3–5 step reading order from the dependency layers. Rules turn those facts into
durable constraints ("98.2% of RPCs (270/275) are paired with handlers — do not leave new RPCs unhandled"), each
with its confidence and citations; `/{channel}/rules.md`, `/{channel}/skill.md`, and `/{channel}/insights.md` are
the Markdown versions. `computeBlastRadius(snapshot, id)` (from `@groundtruth/ir`) answers what a change to a
workspace or entity reaches.

**Visual walkthroughs** come from `visualFlows` in the config: either `capture` blocks that `grt capture` replays
in a browser (it starts `startCommand`, waits for `readyUrl`, runs click/fill/press/wait actions, and saves 2x PNGs
per theme), or `steps` pointing at screenshots already in the repository. Captures go to `.gt/captures` unless a
flow sets `capture.dir` (relative to the config): then `grt capture` writes `<dir>/<step>.<theme>.png` there, so
you can commit them (recompressed as `.webp` or `.jpg` if you like) and CI builds publish them without a browser.
A `route` pattern such as `/users/:id` labels a step without opening it; reach that screen with actions.
`grt extract` copies the images, content-hashed, into `.gt/visuals/<channel>/` and `grt build` publishes them under
`assets/visuals/`. Playwright is an optional peer dependency (`npm i -D playwright`); without a downloaded
browser, `grt capture` uses the system Chrome.

**Architecture diagrams** are drawn by a deterministic, dependency-free layout engine
(`packages/site/src/lib/diagram.ts`), not from raw coordinates:

- *Protocol views* become left-to-right swimlanes: entrypoints (external callers), clients and apps, core
  runtimes (servers and nodes most of the system calls into), and shared code and external services. Bands come
  from each node's kind, role, and distinct callers, never from names.
- *Dependency views* use longest-path layers. Columns are ordered by barycenter sweeps (fewest crossings wins),
  centered, spread to the canvas aspect, and long edges pass through gaps reserved in the columns they cross.
- Edges are bundled per node pair and protocol (both directions merge into one `⇄` edge); ports are spread along
  each card side, and protocol pills (`RPC · 278`) sit on their own curve, clear of cards and of each other.
- Hovering a node or edge spotlights its neighborhood and dims the rest; clicking an edge opens what it carries.

`--base /repo-name/` builds for a GitHub Pages project site: every link, asset, data fetch, and `llms.txt` URL
stays under the base (the e2e suite link-checks a `--base` build). `--site-url` (default `site.baseUrl`) sets
canonical links and the absolute links in `llms.txt`.

## AI summaries (optional)

`@groundtruth/summarize` writes four kinds of plain-English summaries, never raw code dumps:

| Slot | What | Shown on |
| --- | --- | --- |
| `overview` | 2–3 sentences: what the repository is and how its pieces fit together | Home |
| `workspaces` | 1–2 sentences per workspace and collapsed package family | Workspace pages, architecture tables and family cards |
| `flows` | 1–2 sentences per key flow (top 12) | Above each key flow's sequence diagram |
| `compare` | TL;DR of each channel diff | Top of `/compare/<base>...<head>` |

Each summary is keyed by `hash(normalized IR slice + prompt version + provider:model)` in
`.gt/cache/summaries.json`, so a slice that did not change costs zero tokens, and the result is written to
`<data-dir>/summaries.json`: an overlay next to the snapshots, which are never modified. The site drops any entry
whose snapshot or diff hash no longer matches, and labels the rest `AI summary · cached`.

```ts
llm: {
  mode: "surgical",            // "off" (default): no model calls at all
  provider: "anthropic",       // optional: else the first of ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY that is set
  model: "claude-haiku-5-5",   // optional: defaults to a small model per provider
  baseUrl: "http://localhost:11434/v1", // optional: OpenAI-compatible endpoint (provider "openai")
  apiKeyEnv: "MY_KEY",         // optional: read the key from another variable
  budget: { maxTokensPerRun: 150_000 }, // hard cap per run (default 150 000)
},
```

`grt build` summarizes only with `mode: "surgical"` and a key; otherwise it prints why it skipped and the build
stays fully deterministic. `grt summarize` runs the step on its own (`--dry-run` estimates tokens without calls).
Providers are called with native `fetch` (no SDKs). On T3 Code, a cold run is 84 unique summaries (estimated at
about 30k tokens with `--dry-run`), and a nightly that touched a few workspaces re-summarizes only those.

## Deploy

**GitHub Pages, no secrets.** [`t3code-atlas/.github/workflows/docs.yml`](https://github.com/OmarAlex24/t3code-atlas/blob/main/.github/workflows/docs.yml)
is a complete template: a seconds-long `check` job resolves the newest tags with `git ls-remote`, hashes them with
Groundtruth's `HEAD` and the config, and stops if that key was already deployed; otherwise `build` runs
`grt build --base /<repo>/`, validates with `grt doctor`, and `deploy` publishes with `actions/deploy-pages`.
It passes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY` from repository secrets when they exist, so
adding one secret and `llm: { mode: "surgical" }` turns on cached summaries.

**Cloudflare Pages, with live MCP.** The build also writes a self-contained `_worker.js` (no Node built-ins, no
compatibility flags) and a `_routes.json` that limits it to `/mcp` and `/{channel}/mcp`; every other request is
served as a static file. `npx wrangler pages deploy dist` and the site answers MCP over Streamable HTTP. Set the
`GROUNDTRUTH_TOKEN` secret to require a Bearer token on `/mcp` ([private deployments](docs/private-repos.md#cloudflare-pages-with-access-sso)).

## Private repositories

Private code gets the same atlas without publishing anything you do not choose to. The full guide is
[`docs/private-repos.md`](docs/private-repos.md):

- **Git auth:** `repo: { url, tokenEnv: "ACME_GIT_TOKEN" }` sends the token as an `Authorization` header for that
  host only (never in URLs, `.git/config`, snapshots, or logs); SSH remotes use your agent; `repo: "."` documents
  the repository the config lives in, read-only.
- **Privacy:** `privacy: { stripSourceLinks, redactEnvDefaults: "secrets", noindex }` removes links to the git host,
  redacts secret env defaults before anything is written, and keeps search engines out.
- **Access:** `grt serve --require-auth` (Bearer token or browser sign-in, open `/healthz`), a
  [Docker image](docker/Dockerfile), and a Cloudflare `_worker.js` that enforces `GROUNDTRUTH_TOKEN` on `/mcp`
  (or everywhere), alongside Cloudflare Access SSO ([workflow template](templates/private-docs-cloudflare.yml)).
- **PR diff gate:** `grt pr-check` posts one sticky comment per PR with breaking changes (field-level), notable API
  changes, new layer violations, and docs drift, and exits `2` when a `--fail-on-*` policy trips
  ([workflow template](templates/pr-check.yml)).

## MCP

Tools: `search`, `get_entity`, `list_entities`, `find_usages`, `get_flow`, `diff_channels`, `get_architecture`,
`get_doc`, `get_hotspots` (hotspots, co-change pairs, orphans), `get_rules` (JSON, `agents-md`, `skill-md`, or
`cursor-mdc`), and `get_impact` (blast radius); resources: `docs://{channel}/{path}` for every Markdown page.

```sh
grt mcp --remote https://omaralex24.github.io/t3code-atlas   # stdio, backed by any deployed Groundtruth site
grt mcp --dir .gt/out                                        # stdio, backed by local snapshots
```

```jsonc
// Claude Code / any MCP client
{ "mcpServers": { "t3code": { "command": "grt", "args": ["mcp", "--remote", "https://omaralex24.github.io/t3code-atlas"] } } }
```

`grt serve` mounts the Streamable HTTP endpoint locally. To serve MCP from your own Worker or Pages Function:

```ts
// Cloudflare Pages Function at functions/[[path]].ts: serves /mcp and /{channel}/mcp
import { createMcpFetchHandler, createRemoteDataSource } from "@groundtruth/mcp";

const handler = createMcpFetchHandler(createRemoteDataSource("https://example.com/atlas"));
export const onRequest = ({ request }: { request: Request }) => handler(request);
```

## Polyglot repositories (Rust, TypeScript, Swift)

A repository with a Cargo workspace, JS/TS packages, and a Swift app needs no extra config: every
discoverer contributes workspaces, and `.rs`/`.swift` files are analyzed and cached by blob SHA like
JS/TS modules (Cargo's `target/` and Rust/Swift tests are skipped).

- **Workspaces:** Cargo `[workspace].members` globs (and standalone crates such as `src-tauri/`), with
  `path`/`workspace = true` internal dependencies, `[lib]`/`[[bin]]` entrypoints, and a role and runtime
  from the manifest (`cdylib` + `wasm-bindgen` → `wasm`, `cdylib`/`staticlib` → `native`); XcodeGen
  `project.yml`, `Package.swift`, and `*.xcodeproj` apps (`ios`/`native`) unless they are a JS/TS package's
  native module. Rust `use` paths become import edges between crates and modules.
- **Reference:** clap derives (nested subcommands, flattened args, `env`/`default_value` flags, the `match`
  arm that dispatches each command), axum/actix-web/rocket routes (`nest`/`merge`/`scope`/`mount` prefixes,
  paths from constants and `format!`), public serde types as schemas (renames, `tag`/`content`, `flatten`),
  tagged `Request`/`Command` enums as RPC methods (handler arms and constructions across crates),
  `std::env::var`/`env!`/`option_env!` env vars, MCP tools (`json!` tool lists, `#[tool]`, `Tool::new`),
  and `std`/`tokio` `Command::new` spawns.
- **Bridges:** `#[wasm_bindgen]`, `#[uniffi::export]`, and `extern "C"` exports are RPCs (transport =
  the bridge); JS/TS packages importing the wasm module and Swift apps embedding the FFI library are
  their callers, and TS `fetch`/axios calls are paired with Rust routes, so the system map draws
  TypeScript → WASM, Swift → Rust, and web → server edges.

The Rust packs (`@groundtruth/extractors-rust`) read code with a small built-in parser: no native or
WebAssembly dependencies.

## Writing an extractor

```ts
import { defineExtractor } from "@groundtruth/sdk";

export default defineExtractor({
  name: "electron-ipc",
  sinks: [
    {
      id: "handle",
      module: "electron",
      callee: "ipcMain.handle",
      fact: "ipc.handle",
      entity: "ipc-channel",
      args: [
        { index: 0, role: "name" },
        { index: 1, role: "handler" },
      ],
    },
  ],
});
```

Extractors emit **facts**; a `link` phase turns facts into IR entities, nodes, edges, and flows. Fixture tests assert determinism:

```ts
import { assertSnapshotDeterministic } from "@groundtruth/sdk";

await assertSnapshotDeterministic(() => analyze("fixtures/electron-app"));
```

## Packages

| Package | Purpose |
| --- | --- |
| [`@groundtruth/ir`](packages/ir) | Canonical IR types (`schemaVersion: 1`), `canonicalStringify`, SHA-256 content/shape hashing, `normalizeTypeShape`, stable ID builders, permalinks, and a strict runtime `validateSnapshot`. |
| [`@groundtruth/sdk`](packages/sdk) | `defineConfig` + `resolveConfig`, the extractor plugin API (`defineExtractor`, `Sink`, phase contexts), an in-memory `FactStore`, and fixture-test helpers (`assertSnapshotDeterministic`). |
| [`@groundtruth/engine`](packages/engine) | Deterministic pipeline: channel resolution (`refs.lock.json`), read-only materialization (blobless mirror, one batched blob fetch), git-blob-keyed fact cache, oxc parsing, cross-module constant evaluation, sink matching with wrapper following, contract ↔ handler ↔ caller pairing, workspace roles/runtimes, package families, curated graph views, flows, docs drift, and history. |
| [`@groundtruth/extractors-js`](packages/extractors-js) | Generic JS/TS packs: workspaces, CLI (`@effect/cli`, commander, yargs, citty), env, RPC (`@effect/rpc`, method registries, tRPC), HTTP (Effect platform, express, hono, fastify, elysia), Electron IPC, MCP (Effect AI, MCP SDK), schemas (Effect Schema, zod, TS unions), file-based routes, events, and spawned processes. |
| [`@groundtruth/extractors-rust`](packages/extractors-rust) | Generic Rust/Cargo packs and polyglot glue: Cargo and Swift/Xcode workspace discovery, crate import edges, clap CLIs, axum/actix-web/rocket routes, serde schemas and tagged wire protocols, env vars, MCP tools, process spawns, and wasm-bindgen/uniffi/C ABI bridges with TS and Swift callers. |
| [`@groundtruth/diff`](packages/diff) | `diffSnapshots(base, head)` → `SnapshotDiff`: ID/rename/move matching, ref-resolving field-level shape diffs, contravariant-input / covariant-output breaking rules, graph + layer-violation and docs-drift diffs, commit/PR evidence, subsystem release notes. |
| [`@groundtruth/llms`](packages/llms) | Deterministic `llms.txt`, `llms-full.txt`, the Markdown mirror of the site, and the `groundtruth.json` manifest. Depends only on the IR and owns the page plan the site follows. |
| [`@groundtruth/mcp`](packages/mcp) | MCP server (official SDK) over stdio or stateless Streamable HTTP (`Request → Response`), backed by a directory or a deployed site. |
| [`@groundtruth/site`](packages/site) | Static Astro site with React islands: semantic architecture diagrams (swimlanes or layers, bundled edges, protocol pills, hover spotlight, edge inspector, delta overlay on `@xyflow/react`), SVG sequence diagrams, grouped reference pages with type-shape trees, guides with drift banners, the diff explorer, `⌘K`, `.md` siblings, optional AI summary callouts, and the Cloudflare `_worker.js`. |
| [`@groundtruth/summarize`](packages/summarize) | Optional summaries overlay: overview, workspace/family, key-flow, and compare TL;DR prose from normalized IR slices; content-hash cache; Anthropic, OpenAI (or compatible), and Gemini over `fetch`; per-run token budget. |
| [`groundtruth`](packages/cli) (`grt`) | `grt resolve`, `extract`, `diff`, `llms`, `mcp`, `build`, `summarize`, `serve`, `doctor`. |

## Development

```sh
pnpm install
pnpm build       # tsc per package → dist/
pnpm typecheck   # strict TypeScript, sources and tests
pnpm test        # Vitest (resolves workspace packages to src/, no build needed)
pnpm clean
```

CI runs `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, and `pnpm test` on every push to `main` and every pull request.

## License

[MIT](LICENSE)
