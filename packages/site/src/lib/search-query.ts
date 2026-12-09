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
 * Score floors for features whose name matches the query without equalling it: above every
 * non-exact match of other types (at most 700 plus a type boost), below every exact name (1000),
 * with product features above internal subsystems. So `group` opens with the `Board groups`
 * feature, not the `BoardGroup` schema, while `PORT` still opens with the `PORT` variable.
 */
const FEATURE_FLOOR = { product: 780, internal: 720 } as const;
/** Name-match scores at or above this are prefix or substring matches (word and detail matches score below). */
const NAME_MATCH = 300;

/**
 * True when `name` is `needle` (both lower case); for features, also when they differ only by a
 * plural ending, so `workflow` finds the `Workflows` feature as exactly as the `Workflow` schema.
 */
function sameName(item: SearchItem, name: string, needle: string): boolean {
  if (name === needle) return true;
  if (item.t !== "ft") return false;
  return [`${needle}s`, `${needle}es`].includes(name) || [`${name}s`, `${name}es`].includes(needle);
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
    if (sameName(item, name, needle)) score = 1000;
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
    if (score > 0 && score < 1000 && score >= NAME_MATCH && item.t === "ft") score = FEATURE_FLOOR[item.r ?? "product"] + Math.round(score / 10);
    if (score > 0) scored.push({ item, score: score + TYPE_BOOST[item.t] });
  }
  scored.sort((a, b) => b.score - a.score || (a.item.n < b.item.n ? -1 : 1));
  return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Groups ranked results by type for the palette: groups follow their best result (so `flows`
 * opens with the Flows page), and Features come before Reference unless Reference holds an
 * exact name match for `query` that no feature matches exactly (`PORT` opens with `ENV PORT`).
 */
export function groupSearchResults(results: readonly SearchItem[], query = ""): Array<{ t: SearchItem["t"]; items: SearchItem[] }> {
  const byType = new Map<SearchItem["t"], SearchItem[]>();
  for (const item of results) {
    const list = byType.get(item.t) ?? [];
    list.push(item);
    byType.set(item.t, list);
  }
  const order = [...byType.keys()];
  const features = order.indexOf("ft");
  const reference = order.indexOf("e");
  const needle = parseQuery(query).text.toLowerCase();
  const exact = (t: SearchItem["t"]) => needle !== "" && (byType.get(t) ?? []).some((item) => sameName(item, item.n.toLowerCase(), needle));
  if (features > reference && reference >= 0 && !(exact("e") && !exact("ft"))) {
    order.splice(features, 1);
    order.splice(reference, 0, "ft");
  }
  return order.map((t) => ({ t, items: byType.get(t) as SearchItem[] }));
}
