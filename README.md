# Groundtruth

**Architecture docs that cannot lie, because they are compiled from the code.**

Groundtruth (`grt`) statically analyzes a repository and regenerates its architecture documentation on every commit, tag, or nightly. No LLM sits in the loop by default: every box, arrow, flag, and type you see is traced back to a line of source with a permalink.

```
source code ──► extractors ──► facts ──► canonical IR snapshot ──► renderers
 (any commit)   (zero-LLM,      (atomic,    (versioned, hashed,      ├─ architecture maps
                 plugin API)     dedup'd)    validated JSON)          ├─ step-through flows
                                                                       ├─ reference (CLI, env, RPC, IPC, MCP, routes…)
                                                                       ├─ stable ⇄ nightly structural diffs
                                                                       ├─ llms.txt
                                                                       └─ MCP server
```

## Why

Hand-written architecture docs rot the week they are written. LLM-written docs are plausible, expensive, and occasionally invented. Groundtruth takes a third path:

- **Zero-LLM by default.** Static analysis only. Same commit in, byte-identical snapshot out.
- **One canonical IR.** Workspaces, graph, flows, reference entities, docs, and history live in a single, schema-versioned, content-hashed JSON snapshot. Every output is a pure function of it.
- **Diffs are structural, not textual.** Compare `stable` against `nightly` and get "the `thread.create` RPC gained a required `projectId` field", grouped by subsystem — not a wall of changed lines.
- **Docs drift detection.** Hand-written Markdown is indexed and checked against the code: broken links, removed entities, stale signatures.
- **Generic.** Nothing is hard-coded for a framework. Extractors are small plugins; most are declarative call-site `sinks` with no AST code at all.
- **Machine-readable.** Ships `llms.txt` and an MCP server so agents get the same ground truth humans do.
- **Surgical LLM, optional.** `llm: { mode: "surgical" }` may add cached prose summaries on top. Structure is never model-derived.

## Configure in ~30 lines

```ts
// groundtruth.config.ts
import { defineConfig } from "@groundtruth/sdk";

export default defineConfig({
  repo: { url: "https://github.com/acme/app" },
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

## Packages

| Package | Status | Purpose |
| --- | --- | --- |
| [`@groundtruth/ir`](packages/ir) | ✅ Phase 1A | Canonical IR types (`schemaVersion: 1`), `canonicalStringify`, SHA-256 content/shape hashing, `normalizeTypeShape`, stable ID builders, permalinks, and a strict runtime `validateSnapshot`. |
| [`@groundtruth/sdk`](packages/sdk) | ✅ Phase 1A | `defineConfig` + `resolveConfig`, the extractor plugin API (`defineExtractor`, `Sink`, phase contexts), an in-memory `FactStore`, and fixture-test helpers (`assertSnapshotDeterministic`). |
| [`@groundtruth/engine`](packages/engine) | ✅ Phase 1B | Deterministic pipeline: channel resolution (`refs.lock.json`), read-only materialization, git-blob-keyed fact cache, oxc parsing, cross-module constant evaluation, sink matching with wrapper following, contract ↔ handler ↔ caller pairing, workspace roles/runtimes, package families, ELK-laid-out views, flows, docs drift, and history. |
| [`@groundtruth/extractors-js`](packages/extractors-js) | ✅ Phase 1B | Generic JS/TS packs: workspaces, CLI (`@effect/cli`, commander, yargs, citty), env, RPC (`@effect/rpc`, method registries, tRPC), HTTP (Effect platform, express, hono, fastify, elysia), Electron IPC, MCP (Effect AI, MCP SDK), schemas (Effect Schema, zod, TS unions), file-based routes, events and spawned processes. |
| [`@groundtruth/diff`](packages/diff) | ✅ Phase 2 | `diffSnapshots(base, head)` → `SnapshotDiff`: ID/rename/move matching, ref-resolving field-level shape diffs, contravariant-input / covariant-output breaking rules, graph + layer-violation and docs-drift diffs, commit/PR evidence, subsystem release notes. |
| [`@groundtruth/llms`](packages/llms) | ✅ Phase 2 | Deterministic `llms.txt`, `llms-full.txt`, Markdown mirror of the site (`architecture/`, `flows/`, `reference/`, `compare/`), and the `groundtruth.json` site manifest. Depends only on the IR. Owns the page plan the site follows: schemas grouped by workspace (split by directory past 250), standalone pages for the top 60 ranked flows. |
| [`@groundtruth/mcp`](packages/mcp) | ✅ Phase 2 | MCP server (official SDK): `search`, `get_entity`, `list_entities`, `find_usages`, `get_flow`, `diff_channels`, `get_architecture`, `get_doc`, and `docs://{channel}/{path}` resources over stdio or stateless Streamable HTTP (`Request → Response`). |
| [`@groundtruth/site`](packages/site) | ✅ Phase 3 | Static Astro site with React islands: architecture maps on the precomputed ELK layout (`@xyflow/react`, edge inspector, nightly delta overlay), step-through SVG sequence diagrams, reference pages with type-shape trees and wiring panels, guides with drift banners, a structural diff explorer, a `⌘K` palette, and `.md` siblings. Emits a Cloudflare Pages `_worker.js` that serves `/mcp`. |
| [`groundtruth`](packages/cli) (`grt`) | ✅ Phase 3 | `grt resolve`, `grt extract`, `grt diff`, `grt llms`, `grt mcp`, `grt build`, `grt serve`, `grt doctor`. |

## CLI

```sh
grt resolve --config groundtruth.config.ts --print-key          # channels → commits → cache key (refs.lock.json)
grt extract --config groundtruth.config.ts --out .gt/out         # one snapshot.json per channel
grt extract --local-repo ../app --channel stable                 # read a local clone (never modified)
grt doctor .gt/out/stable/snapshot.json                          # validation + coverage report
grt extract --config groundtruth.config.ts --llms                # + compare/<a>...<b>/diff.json, llms.txt, Markdown
grt diff .gt/out/stable/snapshot.json .gt/out/nightly/snapshot.json --repo ../app --markdown diff.md
grt llms --dir .gt/out --site-url https://example.com/atlas       # llms.txt, <channel>/llms-full.txt, <channel>/**/*.md
grt mcp --dir .gt/out                                            # MCP over stdio (or --remote https://example.com/atlas)
grt build --config groundtruth.config.ts --out dist              # extract + diff + llms + static site
grt build --skip-extract --data-dir .gt/out --out dist           # render existing snapshots only
grt serve --dir dist --port 4321                                 # site + MCP at http://127.0.0.1:4321/mcp
```

For every `compare` pair whose channels were extracted, `grt extract` writes `compare/<base>...<head>/diff.json`
(`--skip-diff` to opt out). Diffs cite commits from the full `base..head` git range: a commit is linked to an
entity change when its patch mentions the entity (or a changed field) in the entity's file. In a blobless clone
nothing is fetched unless you pass `grt diff --fetch-missing` (Groundtruth's own remote mirror fetches the needed
blobs in one batch).

Severity rules: inputs (RPC/HTTP/IPC/MCP inputs, CLI flags, env vars) are contravariant, so a new required field,
a narrowed type, or a removed flag is **breaking** and a new optional field is **notable**; outputs are covariant,
so a lost field or widened type is **breaking** and a new union member is **notable**. Removing a public entity is
breaking, adding one is notable, and changes in tests, tooling, or schemas alone are capped.

## Static site

`grt build` renders every channel and compare pair into a static site (Astro, `output: "static"`). Everything on
it comes from `groundtruth.json`, `<channel>/snapshot.json`, and `compare/<a>...<b>/diff.json`; nothing is specific
to one repository.

| Route | What it shows |
| --- | --- |
| `/{channel}` | System map on the precomputed layout, counts with deltas, top changes since the base channel, key flows |
| `/{channel}/architecture`, `/architecture/<workspace>` | System, workspace, and package views; edge inspector; workspace roles, dependencies, owned entities, README |
| `/{channel}/flows`, `/flows/<flow>` | Ranked, filterable flows; step-through sequence diagrams (`←`/`→`) with source permalinks |
| `/{channel}/reference/...` | CLI, env (runtime vs build-time), RPC and HTTP by namespace, IPC, MCP, UI routes, schemas by workspace |
| `/{channel}/guides/<doc>` | Repository Markdown rendered with Shiki, with a fresh/stale/broken drift banner |
| `/{channel}/changes`, `/{channel}/about/coverage` | Releases and commits by subsystem; extractor coverage, pairing, and diagnostics |
| `/compare/<base>...<head>` | Structural diff explorer (severity, kind, subsystem, text), graph and doc drift, release notes |

Every page with a Markdown counterpart has a sibling `.md` (`/stable/architecture.md`), and the build copies
`llms.txt`, `llms-full.txt`, snapshots, and diffs next to the pages. A two-channel build of a 40-workspace
monorepo with 4,000+ schemas and 750 flows comes to about 1,800 files.

Use `--base /repo-name/` for a GitHub Pages project site. `--site-url` (default `site.baseUrl`) sets canonical links
and the absolute links in `llms.txt`.

## MCP

```jsonc
// Claude Code / any MCP client (stdio)
{ "mcpServers": { "groundtruth": { "command": "grt", "args": ["mcp", "--dir", ".gt/out"] } } }
```

Deploying `grt build` output to Cloudflare Pages gives a live MCP endpoint with no extra setup: the build writes a
self-contained `_worker.js` (no Node built-ins, no compatibility flags) and a `_routes.json` that limits it to
`/mcp` and `/{channel}/mcp`; every other request is served as a static file. `grt serve` mounts the same endpoint
locally. To serve MCP from your own Worker or Pages Function instead:

```ts
// Cloudflare Pages Function at functions/[[path]].ts: serves /mcp and /{channel}/mcp
import { createMcpFetchHandler, createRemoteDataSource } from "@groundtruth/mcp";

const handler = createMcpFetchHandler(createRemoteDataSource("https://example.com/atlas"));
export const onRequest = ({ request }: { request: Request }) => handler(request);
```

`extract` materializes each channel into `.gt/src/<channel>` with `git ls-tree` + `git cat-file --batch`
(blobless mirror for remote URLs), so a `--local-repo` is only ever read. Per-file summaries are cached
in `.gt/cache/facts/<packHash>/<blobSha>.json` and shared between channels; repeated runs are
byte-identical with or without the cache.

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

## Development

Requires Node.js ≥ 22 and pnpm 10.

```sh
pnpm install
pnpm build       # tsc per package → dist/
pnpm typecheck   # strict TypeScript, sources and tests
pnpm test        # Vitest (resolves workspace packages to src/, no build needed)
pnpm clean
```

## Showcase

[**t3code-atlas**](https://github.com/OmarAlex24/t3code-atlas) — a living architecture atlas and `stable` vs `nightly` reference for [T3 Code](https://github.com/pingdotgg/t3code), generated by Groundtruth from a single config file.

## License

[MIT](LICENSE)
