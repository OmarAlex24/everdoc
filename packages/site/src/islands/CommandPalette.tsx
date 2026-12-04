import { Command } from "cmdk";
import { useCallback, useEffect, useMemo, useState } from "react";
import { KIND_BADGES, entityProtocol, type Protocol } from "../lib/protocol.js";
import { parseQuery, searchItems, SEARCH_PREFIXES } from "../lib/search-query.js";
import type { SearchIndex, SearchItem } from "../lib/types.js";
import { SearchIcon } from "./icons.js";

export interface CommandPaletteProps {
  /** `/{channel}/search-index.json`. */
  indexUrl: string;
  channelLabel: string;
}

const TYPE_LABELS: Record<SearchItem["t"], string> = { p: "Pages", w: "Workspaces", e: "Reference", f: "Flows", d: "Guides" };
const TYPE_ORDER: SearchItem["t"][] = ["p", "e", "w", "f", "d"];

function badgeFor(item: SearchItem): { text: string; protocol?: Protocol } {
  if (item.t === "e") {
    const protocol = entityProtocol(item.k);
    return { text: KIND_BADGES[item.k as keyof typeof KIND_BADGES] ?? item.k, ...(protocol ? { protocol } : {}) };
  }
  if (item.t === "f") {
    const protocol = entityProtocol(item.k);
    return { text: "FLOW", ...(protocol ? { protocol } : {}) };
  }
  if (item.t === "w") return { text: "PKG" };
  if (item.t === "d") return { text: "DOC" };
  return { text: "PAGE" };
}

/** ⌘K / Ctrl+K command palette over the channel's prebuilt search index, with kind prefixes. */
export default function CommandPalette({ indexUrl, channelLabel }: CommandPaletteProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<SearchIndex | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (index) return;
    try {
      const response = await fetch(indexUrl);
      if (!response.ok) throw new Error(`${response.status}`);
      setIndex((await response.json()) as SearchIndex);
    } catch (cause) {
      setError(`Search index unavailable (${(cause as Error).message}).`);
    }
  }, [index, indexUrl]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((value) => !value);
        return;
      }
      const target = event.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (!typing && event.key === "/" && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        setOpen(true);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("gt:open-search", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("gt:open-search", onOpen);
    };
  }, []);

  useEffect(() => {
    if (open) void load();
    else setQuery("");
  }, [open, load]);

  const results = useMemo(() => (index ? searchItems(index.items, query, 60) : []), [index, query]);
  const parsed = parseQuery(query);
  const grouped = useMemo(() => {
    const groups = new Map<SearchItem["t"], SearchItem[]>();
    for (const item of results) {
      const list = groups.get(item.t) ?? [];
      list.push(item);
      groups.set(item.t, list);
    }
    return TYPE_ORDER.filter((type) => groups.has(type)).map((type) => [type, groups.get(type) as SearchItem[]] as const);
  }, [results]);

  const go = (href: string) => {
    setOpen(false);
    window.location.assign(/^(?:[a-z]+:|\/)/.test(href) ? href : `${index?.base ?? ""}${href}`);
  };

  return (
    <Command.Dialog open={open} onOpenChange={setOpen} label="Search the architecture" shouldFilter={false} loop>
      <div className="gt-palette-input">
        <SearchIcon size={16} />
        <Command.Input value={query} onValueChange={setQuery} placeholder={`Search ${channelLabel}: entities, workspaces, flows, guides…`} autoFocus />
        {parsed.prefix ? <span className="badge badge-neutral">{SEARCH_PREFIXES[parsed.prefix]?.label}</span> : null}
      </div>
      <Command.List>
        {!index && !error ? <Command.Loading>Loading index…</Command.Loading> : null}
        {error ? <div className="gt-palette-empty">{error}</div> : null}
        {index && results.length === 0 ? <Command.Empty>No match for “{parsed.text}”. Try a prefix like rpc, env, cli, mcp, ipc, http, flow, or doc.</Command.Empty> : null}
        {grouped.map(([type, items]) => (
          <Command.Group key={type} heading={TYPE_LABELS[type]}>
            {items.map((item) => {
              const badge = badgeFor(item);
              return (
                <Command.Item key={`${item.t}:${item.h}:${item.n}`} value={`${item.t}:${item.h}:${item.n}`} onSelect={() => go(item.h)}>
                  <span className="badge" style={badge.protocol ? { ["--c" as string]: `var(--p-${badge.protocol})` } : undefined}>
                    {badge.text}
                  </span>
                  <span className={item.t === "e" || item.t === "w" ? "mono gt-palette-name" : "gt-palette-name"}>{item.n}</span>
                  {item.d ? <span className="gt-palette-detail">{item.d}</span> : null}
                </Command.Item>
              );
            })}
          </Command.Group>
        ))}
      </Command.List>
      <div className="gt-palette-foot">
        {Object.keys(SEARCH_PREFIXES)
          .slice(0, 8)
          .map((prefix) => (
            <button key={prefix} type="button" className="kbd" onClick={() => setQuery(`${prefix} `)}>
              {prefix}
            </button>
          ))}
        <span className="faint">
          <kbd>↵</kbd> open · <kbd>esc</kbd> close
        </span>
      </div>
    </Command.Dialog>
  );
}
