/**
 * Client-safe palette search over a prebuilt {@link SearchIndex}: no snapshot imports, so
 * the command palette island stays small.
 */
import type { PackedSearchIndex, SearchIndex, SearchItem } from "./types.js";

/** The anchor a reference entry gets by default: the slug of `<kind>-<name>` (as the page plan slugs entity IDs). */
export function defaultSearchAnchor(kind: string, name: string): string {
  const out = `${kind}-${name}`
    .normalize("NFKD")
    .toLowerCase()
    .replace(/%3a/g, "-")
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return out === "" ? "index" : out;
}

/** Expands the wire format of the search index ({@link PackedSearchIndex}) into its items; accepts the plain format too. */
export function unpackSearchIndex(data: PackedSearchIndex | SearchIndex): SearchIndex {
  if (data.v === 1) return data;
  const items = data.i.map(([typeKind, name, path, anchor, detail]): SearchItem => {
    const [tk = "", ...marks] = (data.s[typeKind] as string).split(";");
    const colon = tk.indexOf(":");
    const t = tk.slice(0, colon) as SearchItem["t"];
    const k = tk.slice(colon + 1);
    const hash = anchor === 0 ? defaultSearchAnchor(k, name) : typeof anchor === "string" ? anchor : undefined;
    const d = detail !== undefined ? data.s[detail] : undefined;
    const r = marks.find((mark): mark is NonNullable<SearchItem["r"]> => mark === "product" || mark === "internal");
    const m = marks.find((mark): mark is NonNullable<SearchItem["m"]> => mark === "alpha" || mark === "beta" || mark === "experimental");
    return { t, k, n: name, h: `${data.s[path]}${hash !== undefined ? `#${hash}` : ""}`, ...(d !== undefined ? { d } : {}), ...(r ? { r } : {}), ...(m ? { m } : {}) };
  });
  return { v: 1, channel: data.channel, base: data.base, items };
}

/** Kind prefixes understood by the command palette (`rpc thread`, `env port`, ...). */
export const SEARCH_PREFIXES: Record<string, { label: string; t?: SearchItem["t"]; kinds?: string[] }> = {
  rpc: { label: "RPC methods", kinds: ["rpc"] },
  env: { label: "Environment variables", kinds: ["env-var"] },
  cli: { label: "CLI commands", kinds: ["cli-command"] },
  mcp: { label: "MCP tools, resources, prompts", kinds: ["mcp-tool", "mcp-resource", "mcp-prompt"] },
  ipc: { label: "IPC channels", kinds: ["ipc-channel"] },
  http: { label: "HTTP routes", kinds: ["http-route"] },
  route: { label: "UI routes", kinds: ["route"] },
  schema: { label: "Schemas", kinds: ["schema"] },
  event: { label: "Events", kinds: ["event"] },
  proc: { label: "Processes", kinds: ["external-process"] },
  feature: { label: "Features", t: "ft" },
  flow: { label: "Flows", t: "f" },
  doc: { label: "Guides", t: "d" },
  ws: { label: "Workspaces", t: "w" },
};

export interface ParsedQuery {
  prefix?: string;
  text: string;
}

export function parseQuery(query: string): ParsedQuery {
  const match = /^([a-z]+)\s+(.*)$/i.exec(query.trimStart());
  if (match && SEARCH_PREFIXES[(match[1] as string).toLowerCase()]) return { prefix: (match[1] as string).toLowerCase(), text: (match[2] as string).trim() };
  const bare = query.trim().toLowerCase();
  if (SEARCH_PREFIXES[bare] && query.endsWith(" ")) return { prefix: bare, text: "" };
  return { text: query.trim() };
}

/** Features listed by the palette before anything is typed (the `feature` prefix lists them all). */
export const MAX_EMPTY_QUERY_FEATURES = 12;

/** Features outrank every other type at the same match quality: they are the product-level answer to a query. */
const TYPE_BOOST: Record<SearchItem["t"], number> = { ft: 8, p: 6, w: 5, f: 2, d: 3, e: 4 };

/**
 * Product features rank by how well they match, like everything else, with two lifts:
 * - a title with a whole word equal to the query (or its plural) scores just below an exact name,
 *   so `group` opens with `Thread groups`, not the `ThreadGroup` schema;
 * - other name matches gain up to {@link PRODUCT_BOOST} in proportion to how much of the title the
 *   query covers, so `work` puts `Workflows` above the `WorkflowRun` schema while `s` or `re`
 *   (a sliver of any title) barely moves them, and a prefix match on a reference name (`POR`,
 *   `ENV PORT`) still beats a feature that only contains the query.
 * Internal subsystems get neither lift: they rank as the subsystem names they are.
 */
const PRODUCT_WORD = 800;
const PRODUCT_BOOST = 24;

/**
 * True when `name` is `needle` (both lower case); for features, also when they differ only by a
 * plural ending, so `workflow` finds the `Workflows` feature as exactly as the `Workflow` schema.
 */
function sameName(item: SearchItem, name: string, needle: string): boolean {
  if (name === needle) return true;
  if (item.t !== "ft") return false;
  return [`${needle}s`, `${needle}es`].includes(name) || [`${name}s`, `${name}es`].includes(needle);
}

/** True when a word of `name` is `needle` or its plural (`Thread groups` for `group`). */
function hasWord(name: string, needle: string): boolean {
  return words(name).some((word) => word === needle || word === `${needle}s` || word === `${needle}es`);
}

function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Ranks index items for a palette query: exact and prefix matches on the name first,
 * then substring, then every query word matching a word of the name or detail.
 */
export function searchItems(items: readonly SearchItem[], query: string, limit = 50): SearchItem[] {
  const { prefix, text } = parseQuery(query);
  const filter = prefix ? SEARCH_PREFIXES[prefix] : undefined;
  const pool = filter ? items.filter((item) => (filter.t ? item.t === filter.t : item.t === "e" && (filter.kinds ?? []).includes(item.k))) : items;
  const needle = text.toLowerCase();
  if (needle === "") {
    // The empty palette samples every type: past the first few features, workspaces and flows come first.
    if (filter?.t === "ft") return pool.slice(0, limit);
    let features = 0;
    return pool.filter((item) => item.t !== "ft" || ++features <= MAX_EMPTY_QUERY_FEATURES).slice(0, limit);
  }
  const queryWords = words(text);
  const scored: Array<{ item: SearchItem; score: number }> = [];
  for (const item of pool) {
    const name = item.n.toLowerCase();
    let score = 0;
    const product = item.t === "ft" && item.r !== "internal";
    if (sameName(item, name, needle)) score = 1000;
    else if (product && hasWord(item.n, needle)) score = PRODUCT_WORD - Math.min(100, name.length);
    else if (name.startsWith(needle)) score = 700 - Math.min(200, name.length);
    else {
      const at = name.indexOf(needle);
      if (at >= 0) score = 500 - Math.min(200, at * 4 + name.length);
      else if (queryWords.length > 0) {
        const haystack = words(`${item.n} ${item.d ?? ""}`);
        const all = queryWords.every((word) => haystack.some((candidate) => candidate.startsWith(word)));
        if (all) score = 200 - Math.min(150, item.n.length);
        else if ((item.d ?? "").toLowerCase().includes(needle)) score = 80;
      }
    }
    if (score > 0 && score < 1000 && product) score += Math.round((PRODUCT_BOOST * Math.min(needle.length, name.length)) / name.length);
    if (score > 0) scored.push({ item, score: score + TYPE_BOOST[item.t] });
  }
  scored.sort((a, b) => b.score - a.score || (a.item.n < b.item.n ? -1 : 1));
  return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Groups ranked results by type for the palette, each group where its best result ranks: the
 * ranking already puts product features first at the same match quality, so `group` opens with
 * Features and `PORT` or `POR` with Reference (`ENV PORT`).
 */
export function groupSearchResults(results: readonly SearchItem[]): Array<{ t: SearchItem["t"]; items: SearchItem[] }> {
  const byType = new Map<SearchItem["t"], SearchItem[]>();
  for (const item of results) {
    const list = byType.get(item.t) ?? [];
    list.push(item);
    byType.set(item.t, list);
  }
  return [...byType].map(([t, items]) => ({ t, items }));
}
