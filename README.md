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
| [`groundtruth`](packages/cli) (`grt`) | ✅ Phase 1B | `grt resolve`, `grt extract`, `grt doctor`. |
| `@groundtruth/diff` | Planned | Snapshot → `SnapshotDiff` and subsystem release notes. |
| `@groundtruth/site`, MCP | Planned | Static site, `llms.txt`, MCP server. |

## CLI

```sh
grt resolve --config groundtruth.config.ts --print-key          # channels → commits → cache key (refs.lock.json)
grt extract --config groundtruth.config.ts --out .gt/out         # one snapshot.json per channel
grt extract --local-repo ../app --channel stable                 # read a local clone (never modified)
grt doctor .gt/out/stable/snapshot.json                          # validation + coverage report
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
