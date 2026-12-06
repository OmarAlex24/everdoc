import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultExclusion, detectFamilies, languageOfPath, mergeWorkspaces } from "@everdoc/engine";
import { makeEntityId, type RefEntity, type Workspace } from "@everdoc/ir";
import { createMemoryFactStore, resolveConfig, type EntityLink, type Extractor, type Fact, type FileImportInput } from "@everdoc/sdk";
import picomatch from "picomatch";
import { describe, expect, it } from "vitest";
import { classifyCrate, lex, parseCargoManifest, parseRust, rustExtractors, rustIndex } from "../src/index.js";
import { strExpr } from "../src/parse.js";

const config = resolveConfig({ repo: { url: "https://github.com/acme/app" } });

/** Runs discovery, file hooks, and link phases of extractor packs over in-memory files (a miniature engine). */
async function analyze(files: Record<string, string>, extractors: readonly Extractor[] = rustExtractors) {
  const paths = Object.keys(files).sort();
  const readFile = async (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT ${path}`);
    return text;
  };
  let workspaces: Workspace[] = [];
  for (const extractor of extractors) {
    if (!extractor.discover) continue;
    workspaces = mergeWorkspaces(workspaces, await extractor.discover({ config, repoRoot: "/", files: paths, readFile, report: () => {} }));
  }
  const workspaceOf = (path: string) => [...workspaces].sort((a, b) => b.path.length - a.path.length).find((workspace) => workspace.path === "." || path.startsWith(`${workspace.path}/`));
  const facts: Fact[] = [];
  for (const path of paths) {
    const workspace = workspaceOf(path);
    if (!workspace) continue;
    for (const extractor of extractors) {
      if (!extractor.file || !picomatch([...(extractor.files ?? [])])(path)) continue;
      await extractor.file({ config, repoRoot: "/", workspace, path, language: languageOfPath(path), text: files[path] as string, emit: (fact) => facts.push({ ...fact, extractor: extractor.name, workspace: fact.workspace ?? workspace.id }), report: () => {} });
    }
  }
  const store = createMemoryFactStore(facts);
  const entities = new Map<string, RefEntity>();
  const links: EntityLink[] = [];
  const imports: FileImportInput[] = [];
  for (const extractor of extractors) {
    await extractor.link?.({
      config,
      facts: store,
      workspaces,
      files: paths,
      workspaceOf: (path) => workspaceOf(path)?.id,
      readFile,
      addEntity: (entity) => {
        if (!entities.has(entity.id)) entities.set(entity.id, entity);
      },
      addLink: (link) => links.push(link),
      addNode: () => {},
      addEdge: () => {},
      addFlow: () => {},
      addImport: (edge) => imports.push(edge),
      report: () => {},
    });
  }
  const linksOf = (id: string, role: EntityLink["role"]) => links.filter((link) => link.entity === id && link.role === role);
  return { workspaces, entities, links, imports, linksOf, facts: store };
}

const cargoWorkspace = (members: string, extra = "") => `[workspace]\nmembers = [${members}]\n\n[workspace.package]\nversion = "1.2.3"\n\n[workspace.dependencies]\n${extra}`;
const crate = (name: string, body = "") => `[package]\nname = "${name}"\nversion.workspace = true\n${body}`;

describe("lexer", () => {
  it("reads raw strings, byte strings, lifetimes, chars, nested comments, and doc comments", () => {
    const tokens = lex(`/// Outer doc
/* outer /* nested */ still comment */
//! inner doc
fn f<'a>(x: &'a str) -> char { let r = r#"raw "quoted" text"#; let b = b"bytes"; let c = '\\n'; let q = 'x'; let e = "esc\\"aped\\u{41}"; r }`);
    expect(tokens[0]).toMatchObject({ k: "id", v: "fn", doc: "Outer doc", line: 4 });
    expect(tokens.filter((token) => token.k === "lt").map((token) => token.v)).toEqual(["a", "a"]);
    expect(tokens.filter((token) => token.k === "str").map((token) => token.v)).toEqual(['raw "quoted" text', "bytes", 'esc"apedA']);
    expect(tokens.filter((token) => token.k === "char").map((token) => token.v)).toEqual(["\n", "x"]);
    const open = tokens.findIndex((token) => token.k === "{");
    expect(tokens[tokens[open]?.end as number]?.k).toBe("}");
  });

  it("keeps ranges, paths, and multi-character punctuation", () => {
    expect(lex("a::b => 1..=2 ..").map((token) => token.v)).toEqual(["a", "::", "b", "=>", "1", "..=", "2", ".."]);
    expect(lex("Vec<Vec<u8>>").map((token) => token.v)).toEqual(["Vec", "<", "Vec", "<", "u8", ">", ">"]);
  });
});

describe("parser", () => {
  it("reads items with attributes, docs, fields, variants, and skips test-only code", () => {
    const file = parseRust(`
use crate::a::{b, c as d, e::*};
/// A thing.
#[derive(Debug, serde::Serialize)]
pub struct Thing { /// The id.
  pub id: u64, #[serde(default)] pub(crate) tags: Vec<String> }
pub enum Op { A, B(String), C { x: i32 } }
pub const NAME: &str = "thing";
impl Thing { pub fn new() -> Self { helper(); Self::make() } }
#[cfg(test)] mod tests { fn hidden() {} }
#[test] fn also_hidden() {}
`);
    const kinds = file.items.map((item) => `${item.kind}:${item.name}`);
    expect(kinds).toEqual(["use:use", "struct:Thing", "enum:Op", "const:NAME", "fn:new"]);
    const thing = file.items[1];
    expect(thing?.kind === "struct" && thing.fields?.map((field) => [field.name, field.vis, field.docs])).toEqual([
      ["id", "pub", "The id."],
      ["tags", "restricted", undefined],
    ]);
    expect(thing?.docs).toBe("A thing.");
    const use = file.items[0];
    expect(use?.kind === "use" && use.entries).toEqual([
      { path: ["crate", "a", "b"], alias: "b" },
      { path: ["crate", "a", "c"], alias: "d" },
      { path: ["crate", "a", "e"], alias: "*", glob: true },
    ]);
    const op = file.items[2];
    expect(op?.kind === "enum" && op.variants.map((variant) => [variant.name, variant.tuple?.length ?? 0, variant.fields?.length ?? 0])).toEqual([
      ["A", 0, 0],
      ["B", 1, 0],
      ["C", 0, 1],
    ]);
    expect(file.fns.map((fn) => [fn.name, fn.impl])).toEqual([["new", "Thing"]]);
  });

  it("reads string expressions: literals, constants, format!, concat!", () => {
    const expr = (source: string) => {
      const tokens = lex(source);
      return strExpr(tokens, 0, tokens.length);
    };
    expect(expr(`"a"`)).toEqual({ s: "a" });
    expect(expr(`crate::routes::API`)).toEqual({ ref: ["crate", "routes", "API"] });
    expect(expr(`&format!("{API}/{{id}}/stop")`)).toEqual({ fmt: "{API}/{{id}}/stop", args: [] });
    expect(expr(`concat!("/v", "1")`)).toEqual({ concat: [{ s: "/v" }, { s: "1" }] });
    expect(expr(`"x".to_string()`)).toEqual({ s: "x" });
    expect(expr(`8080u16`)).toEqual({ s: "8080" });
  });
});

describe("Cargo and Swift discovery", () => {
  it("parses manifests and classifies crates from their targets and dependencies", () => {
    const manifest = parseCargoManifest(`[package]\nname = "acme-ffi"\n\n[lib]\ncrate-type = ["staticlib", "cdylib"]\n\n[dependencies]\nuniffi = "0.30"\n`);
    expect(classifyCrate(manifest, [])).toEqual({ role: "adapter", runtimes: ["native"] });
    expect(classifyCrate(parseCargoManifest(`[package]\nname = "acme-web"\n[lib]\ncrate-type = ["cdylib"]\n[dependencies]\nwasm-bindgen = "0.2"`), [])).toEqual({ role: "adapter", runtimes: ["wasm"] });
    expect(classifyCrate(parseCargoManifest(`[package]\nname = "acme-admin"\n[dependencies]\nclap = "4"`), [{}])).toEqual({ role: "cli", runtimes: ["rust"] });
    expect(classifyCrate(parseCargoManifest(`[package]\nname = "acme-admin"\n[dependencies]\nclap = "4"\naxum = "0.8"`), [{}])).toEqual({ role: "app", runtimes: ["rust"] });
    expect(classifyCrate(parseCargoManifest(`[package]\nname = "acme-protocol"`), [])).toEqual({ role: "contracts", runtimes: ["rust"] });
    expect(classifyCrate(parseCargoManifest(`[package]\nname = "acme-util"`), [])).toEqual({ role: "library", runtimes: ["rust"] });
  });

  it("discovers workspace members (globs, exclude), standalone crates, internal deps, and default bins", async () => {
    const { workspaces } = await analyze({
      "Cargo.toml": cargoWorkspace(`"crates/*"`, `acme-core = { path = "crates/acme-core" }\n`) + `exclude = ["crates/acme-skip"]\n`.replace(/^/, ""),
      "crates/acme-core/Cargo.toml": crate("acme-core"),
      "crates/acme-core/src/lib.rs": "pub fn core() {}",
      "crates/acme-cli/Cargo.toml": crate("acme-cli", `\n[[bin]]\nname = "acme"\npath = "src/main.rs"\n\n[[bin]]\nname = "gen"\nrequired-features = ["codegen"]\n\n[dependencies]\nacme-core.workspace = true\nclap = "4"\n`),
      "crates/acme-cli/src/main.rs": "fn main() {}",
      "tools/standalone/Cargo.toml": `[package]\nname = "standalone"\nversion = "0.1.0"\n`,
      "tools/standalone/src/main.rs": "fn main() {}",
    });
    const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));
    expect([...byName.keys()].sort()).toEqual(["acme-cli", "acme-core", "standalone"]);
    expect(byName.get("acme-cli")).toMatchObject({ role: "cli", version: "1.2.3", dependencies: ["workspace:acme-core"], entrypoints: [{ path: "crates/acme-cli/src/main.rs", symbol: "acme" }] });
    expect(byName.get("acme-core")).toMatchObject({ role: "library", entrypoints: [{ path: "crates/acme-core/src/lib.rs", symbol: "acme_core" }] });
    expect(byName.get("standalone")?.path).toBe("tools/standalone");
  });

  it("marks the library entrypoint of dual lib+bin crates, including a custom [lib] path", async () => {
    const { workspaces } = await analyze({
      "Cargo.toml": cargoWorkspace(`"crates/*"`),
      "crates/acme-cli/Cargo.toml": crate("acme-cli", `\n[lib]\npath = "src/custom_lib.rs"\n\n[[bin]]\nname = "acme-cli"\npath = "src/main.rs"\n\n[dependencies]\nclap = "4"\n`),
      "crates/acme-cli/src/custom_lib.rs": "pub fn run() {}",
      "crates/acme-cli/src/main.rs": "fn main() {}",
    });
    const tool = workspaces.find((workspace) => workspace.name === "acme-cli");
    expect(tool).toMatchObject({ role: "cli" });
    expect(tool?.libraryEntrypoint).toEqual({ path: "crates/acme-cli/src/custom_lib.rs", symbol: "acme_cli" });
    expect(tool?.entrypoints).toEqual(expect.arrayContaining([
      { path: "crates/acme-cli/src/custom_lib.rs", symbol: "acme_cli" },
      { path: "crates/acme-cli/src/main.rs", symbol: "acme-cli" },
    ]));
  });

  it("discovers Swift apps, but not native modules of JS/TS packages", async () => {
    const { workspaces } = await analyze({
      "apps/ios/project.yml": "name: Acme\ntargets:\n  Acme:\n    type: application\n    platform: iOS\n  AcmeMac:\n    type: application\n    platform: macOS\n",
      "apps/ios/Acme/App.swift": "import SwiftUI\n",
      "apps/mobile/package.json": "{}",
      "apps/mobile/modules/Native/Package.swift": 'let package = Package(name: "Native", platforms: [.iOS(.v17)])',
    });
    expect(workspaces.map((workspace) => [workspace.name, workspace.path, workspace.role, workspace.runtimes])).toEqual([["Acme", "apps/ios", "app", ["ios", "native"]]]);
  });
});

const SERVER = {
  "Cargo.toml": cargoWorkspace(`"crates/*"`, `acme-proto = { path = "crates/acme-proto" }\n`),
  "crates/acme-proto/Cargo.toml": crate("acme-proto", `[dependencies]\nserde = "1"\n`),
  "crates/acme-proto/src/lib.rs": `
use serde::{Deserialize, Serialize};
pub const API: &str = "/api";
pub const V1: &str = concat!("/v", "1");
/// Requests.
#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Request { /// Say hello.
  SayHello { name: String }, Shutdown }
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", content = "data")]
pub enum Event { Started(u32), Stopped }
`,
  "crates/acme-server/Cargo.toml": crate("acme-server", `[dependencies]\nacme-proto.workspace = true\naxum = "0.8"\nclap = "4"\n`),
  "crates/acme-server/src/main.rs": `
mod http;
mod dispatch;
fn main() { http::serve(); }
`,
  "crates/acme-server/src/http.rs": `
use acme_proto::{API, V1};
use axum::{routing::{get, post}, Router};
const USERS: &str = "/users";
pub fn serve() { let app = Router::new().route("/", get(root)).nest(API, api()).merge(admin::routes()); }
fn api() -> Router {
    let users = Router::new().route(USERS, get(list).post(create)).route(&format!("{USERS}/{{id}}"), get(show));
    Router::new().nest(V1, users).route("/ping", axum::routing::any(|| async { pong() }))
}
mod admin {
    pub fn routes() -> axum::Router { axum::Router::new().route("/admin/stats", axum::routing::get(stats)) }
    async fn stats() {}
}
async fn root() {}
async fn list() { load(); }
async fn create() {}
async fn show() {}
fn load() {}
fn pong() {}
`,
  "crates/acme-server/src/dispatch.rs": `
use acme_proto::Request;
pub fn handle(request: Request) {
    match request {
        Request::SayHello { name } => greet(name),
        Request::Shutdown => stop(),
    }
}
fn greet(name: String) {}
fn stop() {}
`,
  "crates/acme-client/Cargo.toml": crate("acme-client", `[dependencies]\nacme-proto.workspace = true\nreqwest = "0.12"\n`),
  "crates/acme-client/src/lib.rs": `
use acme_proto::Request;
pub async fn users(client: &Client, base: &str) {
    client.get(format!("{base}/api/v1/users")).send().await;
    send(Method::POST, "/api/v1/users");
    let _ = Request::SayHello { name: String::new() };
    if let Request::Shutdown = last() { }
}
fn send(method: Method, path: &str) {}
`,
};

describe("rust-http", () => {
  it("builds full paths from nest/merge prefixes and constants, pairs handlers, and matches Rust client calls", async () => {
    const { entities, linksOf } = await analyze(SERVER);
    const routes = [...entities.values()].filter((entity) => entity.kind === "http-route").map((entity) => entity.name).sort();
    expect(routes).toEqual(["ANY /api/ping", "GET /", "GET /admin/stats", "GET /api/v1/users", "GET /api/v1/users/{id}", "POST /api/v1/users"]);
    const list = makeEntityId("http-route", "GET", "/api/v1/users");
    expect(linksOf(list, "handle")[0]?.source).toMatchObject({ path: "crates/acme-server/src/http.rs", symbol: "list" });
    expect(linksOf(list, "handle")[0]?.calls?.map((call) => call.name)).toEqual(["load"]);
    expect(linksOf(list, "call").map((link) => link.source.path)).toEqual(["crates/acme-client/src/lib.rs"]);
    expect(linksOf(makeEntityId("http-route", "POST", "/api/v1/users"), "call")).toHaveLength(1);
  });

  it("reads actix-web attribute routes and scopes, and rocket mounts", async () => {
    const { entities } = await analyze({
      "Cargo.toml": `[package]\nname = "web"\nversion = "0.1.0"\n`,
      "src/main.rs": `
#[get("/items/{id}")] async fn item() {}
#[post("/items")] async fn add() {}
#[get("/<name>")] fn hello() {}
fn app() { App::new().service(web::scope("/admin").route("/users", web::get().to(users))).service(web::resource("/health").route(web::get().to(health))); rocket::build().mount("/hello", routes![hello]); }
async fn users() {}
async fn health() {}
`,
    });
    expect([...entities.values()].filter((entity) => entity.kind === "http-route").map((entity) => entity.name).sort()).toEqual(["GET /admin/users", "GET /health", "GET /hello/<name>", "GET /items/{id}", "POST /items"]);
  });
});

describe("rust-schemas and rust-rpc", () => {
  it("turns serde types into schemas and tagged request enums into RPC methods with handlers and callers", async () => {
    const { entities, linksOf } = await analyze(SERVER);
    expect(entities.get("schema:Event")).toMatchObject({
      shape: {
        kind: "union",
        members: [
          { kind: "object", fields: [{ name: "kind", type: { kind: "literal", value: "Started" } }, { name: "data", type: { kind: "primitive", name: "number" } }] },
          { kind: "object", fields: [{ name: "kind", type: { kind: "literal", value: "Stopped" } }] },
        ],
      },
    });
    const hello = entities.get("rpc:Request.say-hello");
    expect(hello).toMatchObject({ method: "say-hello", namespace: "Request", transport: "json", description: "Say hello.", input: { kind: "object", fields: [{ name: "name", type: { kind: "primitive", name: "string" } }] } });
    expect(linksOf("rpc:Request.say-hello", "handle").map((link) => link.source.path)).toEqual(["crates/acme-server/src/dispatch.rs"]);
    expect(linksOf("rpc:Request.say-hello", "call").map((link) => link.source.path)).toEqual(["crates/acme-client/src/lib.rs"]);
    // `if let Request::Shutdown = ..` is a pattern, not a construction.
    expect(linksOf("rpc:Request.shutdown", "call")).toEqual([]);
    expect(entities.has("rpc:Event.Started")).toBe(false);
  });

  it("recognizes control-flow and assignment match arms in a dispatcher while ignoring pure data helpers", async () => {
    const { linksOf } = await analyze({
      "Cargo.toml": `[package]\nname = "daemon"\nversion = "0.1.0"\n`,
      "src/main.rs": `
use serde::Deserialize;
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Command {
    Configure { interval: u64 },
    SetStreaming { enabled: bool },
    Shutdown,
}
fn label(cmd: &Command) -> &'static str {
    match cmd {
        Command::Configure { .. } => "configure",
        Command::SetStreaming { .. } => "setStreaming",
        Command::Shutdown => "shutdown",
    }
}
fn run(commands: Vec<Command>) {
    let mut streaming = false;
    for cmd in commands {
        match cmd {
            Command::Configure { interval } => apply(interval),
            Command::SetStreaming { enabled } => streaming = enabled,
            Command::Shutdown => break,
        }
    }
}
fn apply(_interval: u64) {}
`,
    });
    expect(linksOf("rpc:Command.configure", "handle").map((link) => link.source.symbol)).toEqual(["run"]);
    expect(linksOf("rpc:Command.setStreaming", "handle").map((link) => link.source.symbol)).toEqual(["run"]);
    expect(linksOf("rpc:Command.shutdown", "handle").map((link) => link.source.symbol)).toEqual(["run"]);
  });
});

describe("rust-index", () => {
  it("adds file imports for crate and module `use` paths and resolves calls across modules", async () => {
    const { imports, facts } = await analyze(SERVER);
    expect(imports).toEqual(expect.arrayContaining([
      { from: "crates/acme-server/src/http.rs", to: "crates/acme-proto/src/lib.rs", line: 2 },
      { from: "crates/acme-client/src/lib.rs", to: "crates/acme-proto/src/lib.rs", line: 2 },
    ]));
    const index = await rustIndex({ facts, workspaces: (await analyze(SERVER)).workspaces, files: Object.keys(SERVER), readFile: async (path) => SERVER[path as keyof typeof SERVER] });
    const file = index.files.get("crates/acme-server/src/main.rs");
    expect(file && index.resolveFn(file, [], ["http", "serve"])?.file.path).toBe("crates/acme-server/src/http.rs");
    expect(index.evalStr({ fmt: "{API}{V1}/x", args: [] }, "crates/acme-server/src/http.rs", 2)).toEqual({ value: "/api/v1/x", complete: true });
  });
});

describe("rust-cli", () => {
  it("builds clap command trees with flattened args, env flags, value enums, and dispatch handlers", async () => {
    const { entities, linksOf } = await analyze({
      "Cargo.toml": `[package]\nname = "tool"\nversion = "0.1.0"\n[[bin]]\nname = "tl"\npath = "src/main.rs"\n[dependencies]\nclap = "4"\n`,
      "src/main.rs": `
use clap::{Args, Parser, Subcommand, ValueEnum};
const DEFAULT_LEVEL: &str = "warn";
/// The tool.
#[derive(Parser)]
struct Cli {
    #[command(flatten)]
    common: Common,
    #[command(subcommand)]
    command: Command,
}
#[derive(Args)]
struct Common {
    /// Log level.
    #[arg(long, env = "TL_LOG", default_value = DEFAULT_LEVEL)]
    log: String,
}
#[derive(Subcommand)]
enum Command {
    /// Build things.
    Build(BuildArgs),
    #[command(subcommand, name = "remote-op")]
    Remote(RemoteCommand),
}
#[derive(Args)]
struct BuildArgs {
    /// Output format.
    #[arg(long, value_enum, default_value_t = Format::Json)]
    format: Format,
    /// Files.
    files: Vec<String>,
    #[arg(short = 'j', long = "jobs")]
    jobs: Option<u32>,
}
#[derive(Clone, ValueEnum)]
enum Format { Json, PlainText }
#[derive(Subcommand)]
enum RemoteCommand { Add { #[arg(long)] url: String }, Remove }
fn main() {
    let cli = Cli::parse();
    match cli.command {
        Command::Build(args) => build(args),
        Command::Remote(command) => match command {
            RemoteCommand::Add { url } => add(url),
            RemoteCommand::Remove => remove(),
        },
    }
}
fn build(args: BuildArgs) {}
fn add(url: String) {}
fn remove() {}
`,
    });
    const names = [...entities.values()].filter((entity) => entity.kind === "cli-command").map((entity) => entity.name).sort();
    expect(names).toEqual(["tl", "tl build", "tl remote-op", "tl remote-op add", "tl remote-op remove"]);
    const root = entities.get(makeEntityId("cli-command", "tl"));
    expect(root?.kind === "cli-command" && root.flags).toEqual([{ name: "log", type: { kind: "primitive", name: "string" }, default: "warn", description: "Log level. [env: TL_LOG]" }]);
    const build = entities.get(makeEntityId("cli-command", "tl", "build"));
    expect(build?.kind === "cli-command" && build.flags).toEqual([
      { name: "format", type: { kind: "union", members: [{ kind: "literal", value: "json" }, { kind: "literal", value: "plain-text" }] }, default: "Format::Json", description: "Output format." },
      { name: "jobs", short: "j", type: { kind: "primitive", name: "number" } },
    ]);
    expect(build?.kind === "cli-command" && build.args).toEqual([{ name: "files", type: { kind: "array", element: { kind: "primitive", name: "string" } }, optional: true, description: "Files." }]);
    expect(linksOf(makeEntityId("cli-command", "tl", "remote-op", "add"), "handle")[0]?.calls?.map((call) => call.name)).toEqual(["add"]);
    expect(linksOf(makeEntityId("cli-command", "tl"), "handle")[0]?.source.symbol).toBe("main");
    expect(entities.get("env-var:TL_LOG")).toMatchObject({ default: "warn", required: false, description: "Log level." });
  });
});

describe("rust-env, rust-mcp, rust-spawn, rust-ffi", () => {
  it("reads env vars with requiredness, defaults, build-time phase, and constant names; skips Cargo's own", async () => {
    const { entities } = await analyze({
      "Cargo.toml": `[package]\nname = "envy"\nversion = "0.1.0"\n`,
      "src/lib.rs": `
const KEY: &str = "APP_API_KEY";
pub fn read() {
    let url = std::env::var("DATABASE_URL").expect("set it");
    let level = env::var("APP_LOG").unwrap_or("info".to_string());
    let key = std::env::var(KEY)?;
    let version = env!("CARGO_PKG_VERSION");
    let commit = option_env!("APP_COMMIT");
    let home = std::env::var_os("HOME");
}
`,
    });
    const env = (name: string) => entities.get(`env-var:${name}`);
    expect(env("DATABASE_URL")).toMatchObject({ required: true });
    expect(env("APP_LOG")).toMatchObject({ required: false, default: "info" });
    expect(env("APP_API_KEY")).toMatchObject({ required: true, secret: true });
    expect(env("APP_COMMIT")).toMatchObject({ tags: ["build-time"], required: false });
    expect(env("CARGO_PKG_VERSION")).toBeUndefined();
    expect(env("HOME")).toBeDefined();
  });

  it("finds MCP tools from json! lists, #[tool] functions, and Tool::new, with dispatch handlers", async () => {
    const { entities, linksOf } = await analyze({
      "Cargo.toml": `[package]\nname = "mcp"\nversion = "0.1.0"\n`,
      "src/lib.rs": `
const LIST: &str = "list_files";
fn tools() -> Value { json!([{ "name": LIST, "description": "List files.", "inputSchema": schema(json!({ "dir": { "type": "string" } }), &["dir"]) }]) }
fn call(method: &str, name: &str) { match method { "tools/call" => match name { "list_files" => list(), _ => {} }, _ => {} } }
fn list() {}
#[tool(description = "Read a file.")]
async fn read_file(path: String) { open(path); }
fn more() { let t = Tool::new("grep", "Search text.", schema()); }
fn open(path: String) {}
`,
    });
    expect(entities.get("mcp-tool:list_files")).toMatchObject({ description: "List files.", input: { kind: "object", fields: [{ name: "dir", type: { kind: "primitive", name: "string" } }] } });
    expect(entities.get("mcp-tool:read_file")).toMatchObject({ description: "Read a file.", attributes: { framework: "rmcp" } });
    expect(entities.get("mcp-tool:grep")).toMatchObject({ description: "Search text." });
    expect(linksOf("mcp-tool:list_files", "handle")[0]?.calls?.map((call) => call.name)).toEqual(["list"]);
  });

  it("finds std/tokio process spawns but not clap's builder Command", async () => {
    const { entities } = await analyze({
      "Cargo.toml": `[package]\nname = "spawny"\nversion = "0.1.0"\n`,
      "src/lib.rs": `use std::process::Command;\nconst GIT: &str = "git";\npub fn run() { Command::new(GIT).arg("status").output(); tokio::process::Command::new("/usr/bin/ssh").args(["-T", "host"]).spawn(); }`,
      "src/cli.rs": `use clap::Command;\npub fn cli() -> Command { Command::new("spawny").about("not a process") }`,
    });
    const processes = [...entities.values()].filter((entity) => entity.kind === "external-process");
    expect(processes.map((entity) => entity.kind === "external-process" && [entity.command, entity.args])).toEqual([
      ["git", ["status"]],
      ["ssh", ["-T", "host"]],
    ]);
  });

  it("exports wasm-bindgen and uniffi functions as bridge RPCs with Swift callers", async () => {
    const { entities, linksOf } = await analyze({
      "Cargo.toml": cargoWorkspace(`"crates/*"`),
      "crates/acme-ffi/Cargo.toml": crate("acme-ffi", `[lib]\ncrate-type = ["cdylib", "staticlib"]\n[dependencies]\nuniffi = "0.30"\n`),
      "crates/acme-ffi/src/lib.rs": `
uniffi::setup_scaffolding!();
#[uniffi::export]
pub fn core_version() -> String { String::new() }
pub struct Engine;
#[uniffi::export]
impl Engine { pub fn unlock_vault(&self) {} fn private_helper(&self) {} }
`,
      "crates/acme-wasm/Cargo.toml": crate("acme-wasm", `[lib]\ncrate-type = ["cdylib"]\n[dependencies]\nwasm-bindgen = "0.2"\n`),
      "crates/acme-wasm/src/lib.rs": `#[wasm_bindgen(js_name = checkHost)]\npub fn check_host(host: &str) -> bool { true }`,
      "apps/ios/project.yml": "name: Acme\ntargets:\n  Acme:\n    type: application\n    platform: iOS\n    dependencies:\n      - framework: ../../target/AcmeFFI.xcframework\n",
      "apps/ios/Acme/Model.swift": "final class Model {\n  func open() { engine.unlockVault()\n    print(coreVersion()) }\n}\n",
    });
    expect(entities.get("rpc:Engine.unlockVault")).toMatchObject({ transport: "uniffi", method: "unlockVault", namespace: "Engine" });
    expect(entities.get("rpc:acme_ffi.coreVersion")).toMatchObject({ transport: "uniffi" });
    expect(entities.has("rpc:Engine.privateHelper")).toBe(false);
    expect(entities.get("rpc:acme_wasm.checkHost")).toMatchObject({ transport: "wasm-bindgen", method: "checkHost" });
    expect(linksOf("rpc:Engine.unlockVault", "call").map((link) => `${link.source.path}:${link.source.line}`)).toEqual(["apps/ios/Acme/Model.swift:2"]);
    expect(linksOf("rpc:acme_ffi.coreVersion", "call")).toHaveLength(1);
  });
});

describe("engine support for polyglot repositories", () => {
  it("merges discoverers, renaming colliding IDs and keeping the first owner of a directory", () => {
    const ws = (name: string, path: string, dependencies: string[] = [], manifest = "package.json"): Workspace => ({ id: makeEntityId("workspace", name), name, path, role: "unknown", runtimes: [], dependencies, entrypoints: [], manifest: { path: `${path}/${manifest}` } });
    const js = [ws("acme", "packages/acme"), ws("web", "apps/web")];
    const merged = mergeWorkspaces(js, [ws("acme", "crates/acme", [], "Cargo.toml"), ws("acme-cli", "crates/acme-cli", ["workspace:acme"], "Cargo.toml"), ws("dup", "apps/web", [], "Cargo.toml")]);
    expect(merged.map((workspace) => [workspace.id, workspace.path])).toEqual([
      ["workspace:acme", "packages/acme"],
      ["workspace:acme-cli", "crates/acme-cli"],
      ["workspace:acme:crates/acme", "crates/acme"],
      ["workspace:web", "apps/web"],
    ]);
    expect(merged.find((workspace) => workspace.name === "acme-cli")?.dependencies).toEqual(["workspace:acme:crates/acme"]);
  });

  it("treats the shared crate-name prefix as a scope when detecting families", () => {
    const crates = ["core", "cli", "server", "proto", "client"].map((part): Workspace => ({ id: `workspace:acme-${part}`, name: `acme-${part}`, path: `crates/acme-${part}`, role: "library", runtimes: [], dependencies: [], entrypoints: [], manifest: { path: `crates/acme-${part}/Cargo.toml` } }));
    expect(detectFamilies(crates)).toEqual([]);
  });

  it("excludes Cargo's target directory and Rust/Swift tests from analysis", () => {
    expect(defaultExclusion("target/debug/build/out.rs")).toBe("target/");
    expect(defaultExclusion("crates/a/tests/api.rs")).toBe("test");
    expect(defaultExclusion("crates/a/src/server_tests.rs")).toBe("test");
    expect(defaultExclusion("apps/ios/AcmeTests/LoginTests.swift")).toBe("test");
    expect(defaultExclusion("crates/a/src/lib.rs")).toBeUndefined();
    expect(defaultExclusion("apps/ios/Acme/Requests.swift")).toBeUndefined();
  });
});

describe("genericity", () => {
  it("hard-codes no analyzed project anywhere in the sources (the public showcases included)", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mjs|js|astro|css)$/.test(name) && /klav|t3code|t3tools|pingdotgg/i.test(readFileSync(path, "utf8"))) offenders.push(path);
      }
    };
    for (const pkg of readdirSync(root)) {
      const src = join(root, pkg, "src");
      try {
        if (statSync(src).isDirectory()) walk(src);
      } catch {
        // No sources.
      }
    }
    expect(offenders).toEqual([]);
  });
});
