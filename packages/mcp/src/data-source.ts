import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Snapshot, SnapshotDiff } from "@everdoc/ir";
import { SITE_MANIFEST_FILE, type SiteManifest } from "@everdoc/llms";

export interface ComparePair {
  base: string;
  head: string;
}

/**
 * Where the MCP server reads snapshots and diffs from. Implementations cache parsed
 * JSON, so one instance can serve many (stateless) MCP sessions.
 */
export interface DataSource {
  /** Directory or base URL, for diagnostics. */
  readonly origin: string;
  /** Channel names in display order (the first is the default after `stable`). */
  channels(): Promise<string[]>;
  snapshot(channel: string): Promise<Snapshot>;
  /** Precomputed `compare/<base>...<head>/diff.json` pairs. */
  compares(): Promise<ComparePair[]>;
  /** A precomputed diff, or `undefined` when none was generated. */
  diff(base: string, head: string): Promise<SnapshotDiff | undefined>;
}

const CHANNEL = /^[a-z][a-z0-9-]*$/;

/**
 * Reads an `everdoc extract` / `everdoc llms` output directory: `<dir>/<channel>/snapshot.json`
 * and `<dir>/compare/<base>...<head>/diff.json`. Files are re-read when they change.
 */
export function createDirectoryDataSource(outDir: string): DataSource {
  const root = resolve(outDir);
  const cache = new Map<string, { mtimeMs: number; value: unknown }>();
  const readJson = <T>(path: string): T | undefined => {
    if (!existsSync(path)) return undefined;
    const { mtimeMs } = statSync(path);
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === mtimeMs) return hit.value as T;
    const value = JSON.parse(readFileSync(path, "utf8")) as T;
    cache.set(path, { mtimeMs, value });
    return value;
  };
  const manifest = () => readJson<SiteManifest>(join(root, SITE_MANIFEST_FILE));
  return {
    origin: root,
    async channels() {
      const fromManifest = manifest()?.channels.map((channel) => channel.name).filter((name) => existsSync(join(root, name, "snapshot.json")));
      if (fromManifest && fromManifest.length > 0) return fromManifest;
      if (!existsSync(root)) return [];
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && CHANNEL.test(entry.name) && existsSync(join(root, entry.name, "snapshot.json")))
        .map((entry) => entry.name)
        .sort();
    },
    async snapshot(channel) {
      if (!CHANNEL.test(channel)) throw new Error(`Invalid channel name "${channel}"`);
      const snapshot = readJson<Snapshot>(join(root, channel, "snapshot.json"));
      if (!snapshot) throw new Error(`No snapshot for channel "${channel}" in ${root}`);
      return snapshot;
    },
    async compares() {
      const dir = join(root, "compare");
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "diff.json")))
        .map((entry) => parsePair(entry.name))
        .filter((pair): pair is ComparePair => pair !== undefined)
        .sort((a, b) => compare(`${a.base}...${a.head}`, `${b.base}...${b.head}`));
    },
    async diff(base, head) {
      if (!CHANNEL.test(base) || !CHANNEL.test(head)) return undefined;
      return readJson<SnapshotDiff>(join(root, "compare", `${base}...${head}`, "diff.json"));
    },
  };
}

export interface RemoteDataSourceOptions {
  /** Custom fetch (tests, service bindings). Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** How long fetched JSON is reused, in milliseconds. Default 5 minutes. */
  ttlMs?: number;
  /** Sent as `Authorization: Bearer <token>` on every request (a protected `everdoc serve` or Pages site). */
  token?: string;
  /** Extra headers sent on every request (e.g. Cloudflare Access service-token headers). */
  headers?: Record<string, string>;
}

/**
 * Reads a deployed Everdoc static site over HTTP: `<baseUrl>/everdoc.json`,
 * `<baseUrl>/<channel>/snapshot.json`, and `<baseUrl>/compare/<base>...<head>/diff.json`.
 */
export function createRemoteDataSource(baseUrl: string, options: RemoteDataSourceOptions = {}): DataSource {
  const base = baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const ttl = options.ttlMs ?? 5 * 60 * 1000;
  const token = options.token?.trim();
  const headers: Record<string, string> = { ...options.headers, accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const getJson = <T>(path: string): Promise<T | undefined> => {
    const hit = cache.get(path);
    if (hit && Date.now() - hit.at < ttl) return hit.value as Promise<T | undefined>;
    const value = (async () => {
      const response = await doFetch(`${base}/${path}`, { headers });
      if (response.status === 404) return undefined;
      if (response.status === 401 || response.status === 403) {
        // Never echo the token: the message names only the URL and how to authenticate.
        throw new Error(
          `GET ${base}/${path} failed: ${response.status} ${response.status === 401 ? "Unauthorized" : "Forbidden"} (${token ? "the token was rejected" : "this site requires a token: pass --token-env <VAR>"})`,
        );
      }
      if (!response.ok) throw new Error(`GET ${base}/${path} failed: ${response.status} ${response.statusText}`);
      return (await response.json()) as T;
    })();
    value.catch(() => cache.delete(path));
    cache.set(path, { at: Date.now(), value });
    return value;
  };
  return {
    origin: base,
    async channels() {
      const manifest = await getJson<SiteManifest>(SITE_MANIFEST_FILE);
      if (!manifest) throw new Error(`${base}/${SITE_MANIFEST_FILE} not found; regenerate the site with \`everdoc llms\``);
      return manifest.channels.map((channel) => channel.name);
    },
    async snapshot(channel) {
      if (!CHANNEL.test(channel)) throw new Error(`Invalid channel name "${channel}"`);
      const snapshot = await getJson<Snapshot>(`${channel}/snapshot.json`);
      if (!snapshot) throw new Error(`No snapshot for channel "${channel}" at ${base}`);
      return snapshot;
    },
    async compares() {
      const manifest = await getJson<SiteManifest>(SITE_MANIFEST_FILE);
      return (manifest?.compare ?? []).map((pair) => ({ base: pair.base, head: pair.head }));
    },
    async diff(baseChannel, head) {
      if (!CHANNEL.test(baseChannel) || !CHANNEL.test(head)) return undefined;
      return getJson<SnapshotDiff>(`compare/${baseChannel}...${head}/diff.json`);
    },
  };
}

function parsePair(name: string): ComparePair | undefined {
  const [base, head, extra] = name.split("...");
  return base && head && extra === undefined && CHANNEL.test(base) && CHANNEL.test(head) ? { base, head } : undefined;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
