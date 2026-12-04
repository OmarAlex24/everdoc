# Groundtruth

[![CI](https://github.com/OmarAlex24/groundtruth/actions/workflows/ci.yml/badge.svg)](https://github.com/OmarAlex24/groundtruth/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Architecture docs that cannot lie, because they are compiled from the code.**

Groundtruth (`grt`) statically analyzes a repository and regenerates its architecture documentation on every commit, tag, or nightly. No LLM sits in the loop: every box, arrow, flag, and type you see is traced back to a line of source with a permalink.

**See it live:** [**T3 Code Atlas**](https://omaralex24.github.io/t3code-atlas/), a living atlas of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) (`stable` vs `nightly`), generated from a [31-line config](https://github.com/OmarAlex24/t3code-atlas/blob/main/groundtruth.config.ts) and redeployed by a scheduled workflow whenever upstream tags a release.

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
- **Machine-readable.** Ships `llms.txt`, a Markdown twin of every page, and an MCP server, so agents get the same ground truth humans do.
- **Surgical LLM, optional.** `llm: { mode: "surgical" }` may add cached prose summaries on top. Structure is never model-derived.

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

`grt build` reads the repository named in the config through a blobless mirror in `.gt/`; pass `--local-repo <dir>` to read a local clone instead (it is never modified).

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
grt build --config groundtruth.config.ts --out dist              # extract + diff + llms + static site
grt build --config groundtruth.config.ts --base /atlas/ --out dist   # site served from a sub-path (GitHub Pages)
grt build --skip-extract --data-dir .gt/out --out dist           # render existing snapshots only
grt serve --dir dist --base /atlas/ --port 4321                  # site + MCP at http://127.0.0.1:4321/atlas/mcp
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
| `/{channel}` | System map on the precomputed layout, counts with deltas, top changes since the base channel, key flows |
| `/{channel}/architecture`, `/architecture/<workspace>` | System, workspace, and package views; edge inspector; workspace roles, dependencies, owned entities, README |
| `/{channel}/flows`, `/flows/<flow>` | Ranked, filterable flows; step-through sequence diagrams (`←`/`→`) with source permalinks |
| `/{channel}/reference/...` | CLI, env (runtime vs build-time), RPC and HTTP by namespace, IPC, MCP, UI routes, schemas by workspace |
| `/{channel}/guides/<doc>` | Repository Markdown rendered with Shiki, with a fresh/stale/broken drift banner |
| `/{channel}/changes`, `/{channel}/about/coverage` | Releases and commits by subsystem; extractor coverage, pairing, and diagnostics |
| `/compare/<base>...<head>` | Structural diff explorer (severity, kind, subsystem, text), graph and doc drift, release notes |

<kbd>⌘K</kbd> searches the channel; <kbd>c</kbd> switches channel and keeps the page. Every page with a Markdown
counterpart has a sibling `.md` (`/stable/architecture.md`), and the build copies `llms.txt`, `llms-full.txt`,
snapshots, and diffs next to the pages.

`--base /repo-name/` builds for a GitHub Pages project site: every link, asset, data fetch, and `llms.txt` URL
stays under the base (the e2e suite link-checks a `--base` build). `--site-url` (default `site.baseUrl`) sets
canonical links and the absolute links in `llms.txt`.

## Deploy

**GitHub Pages, no secrets.** [`t3code-atlas/.github/workflows/docs.yml`](https://github.com/OmarAlex24/t3code-atlas/blob/main/.github/workflows/docs.yml)
is a complete template: a seconds-long `check` job resolves the newest tags with `git ls-remote`, hashes them with
Groundtruth's `HEAD` and the config, and stops if that key was already deployed; otherwise `build` runs
`grt build --base /<repo>/`, validates with `grt doctor`, and `deploy` publishes with `actions/deploy-pages`.

**Cloudflare Pages, with live MCP.** The build also writes a self-contained `_worker.js` (no Node built-ins, no
compatibility flags) and a `_routes.json` that limits it to `/mcp` and `/{channel}/mcp`; every other request is
served as a static file. `npx wrangler pages deploy dist` and the site answers MCP over Streamable HTTP.

## MCP

Tools: `search`, `get_entity`, `list_entities`, `find_usages`, `get_flow`, `diff_channels`, `get_architecture`,
`get_doc`; resources: `docs://{channel}/{path}` for every Markdown page.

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
| [`@groundtruth/engine`](packages/engine) | Deterministic pipeline: channel resolution (`refs.lock.json`), read-only materialization (blobless mirror, one batched blob fetch), git-blob-keyed fact cache, oxc parsing, cross-module constant evaluation, sink matching with wrapper following, contract ↔ handler ↔ caller pairing, workspace roles/runtimes, package families, ELK-laid-out views, flows, docs drift, and history. |
| [`@groundtruth/extractors-js`](packages/extractors-js) | Generic JS/TS packs: workspaces, CLI (`@effect/cli`, commander, yargs, citty), env, RPC (`@effect/rpc`, method registries, tRPC), HTTP (Effect platform, express, hono, fastify, elysia), Electron IPC, MCP (Effect AI, MCP SDK), schemas (Effect Schema, zod, TS unions), file-based routes, events, and spawned processes. |
| [`@groundtruth/diff`](packages/diff) | `diffSnapshots(base, head)` → `SnapshotDiff`: ID/rename/move matching, ref-resolving field-level shape diffs, contravariant-input / covariant-output breaking rules, graph + layer-violation and docs-drift diffs, commit/PR evidence, subsystem release notes. |
| [`@groundtruth/llms`](packages/llms) | Deterministic `llms.txt`, `llms-full.txt`, the Markdown mirror of the site, and the `groundtruth.json` manifest. Depends only on the IR and owns the page plan the site follows. |
| [`@groundtruth/mcp`](packages/mcp) | MCP server (official SDK) over stdio or stateless Streamable HTTP (`Request → Response`), backed by a directory or a deployed site. |
| [`@groundtruth/site`](packages/site) | Static Astro site with React islands: architecture maps (`@xyflow/react`, edge inspector, delta overlay), SVG sequence diagrams, reference pages with type-shape trees, guides with drift banners, the diff explorer, `⌘K`, `.md` siblings, and the Cloudflare `_worker.js`. |
| [`groundtruth`](packages/cli) (`grt`) | `grt resolve`, `extract`, `diff`, `llms`, `mcp`, `build`, `serve`, `doctor`. |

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
