import { ArrowDownIcon, ArrowRightLeftIcon, ArrowUpIcon, CornerDownLeftIcon, SearchIcon } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { KindBadge } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import {
  Command,
  CommandCollection,
  CommandDialog,
  CommandDialogPopup,
  CommandDialogTrigger,
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
  CommandSeparator,
  CommandShortcut,
} from "../components/ui/command.js";
import { Kbd, KbdGroup } from "../components/ui/kbd.js";
import { entityProtocol, FLAG_MATURITY_LABEL } from "../lib/protocol.js";
import { groupSearchResults, parseQuery, searchItems, SEARCH_PREFIXES, unpackSearchIndex } from "../lib/search-query.js";
import type { PackedSearchIndex, SearchIndex, SearchItem } from "../lib/types.js";

export interface CommandPaletteProps {
  /** `/{channel}/search-index.json`, fetched the first time the palette opens (never on page load). */
  indexUrl: string;
  channelLabel: string;
  /** Other channels (and compare pages) to jump to, at the equivalent page. */
  switches: Array<{ label: string; href: string; detail?: string }>;
}

const TYPE_LABELS: Record<SearchItem["t"], string> = { ft: "Features", p: "Pages", w: "Workspaces", e: "Reference", f: "Flows", d: "Guides" };
const PREFIX_HINTS = ["rpc", "http", "ipc", "mcp", "cli", "env", "schema", "flow", "doc"];

interface Row {
  key: string;
  label: string;
  detail?: string;
  href: string;
  item?: SearchItem;
  shortcut?: string;
}

interface Group {
  value: string;
  items: Row[];
}

function badge(item: SearchItem) {
  if (item.t === "ft") return <KindBadge label={item.r === "internal" ? "INTERNAL" : "FEATURE"} />;
  if (item.t === "e") return <KindBadge kind={item.k} />;
  if (item.t === "f") {
    const protocol = entityProtocol(item.k);
    return <KindBadge label="Flow" {...(protocol ? { protocol } : {})} />;
  }
  return <Badge variant="outline">{item.t === "w" ? "Package" : item.t === "d" ? "Guide" : "Page"}</Badge>;
}

/** ⌘K / Ctrl+K command palette (coss Command) over the channel's prebuilt search index, with kind prefixes. The index loads on first open. */
export default function CommandPalette({ indexUrl, channelLabel, switches }: CommandPaletteProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<SearchIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mac, setMac] = useState(false);

  const load = useCallback(async () => {
    if (index) return;
    try {
      const response = await fetch(indexUrl);
      if (!response.ok) throw new Error(`${response.status}`);
      setIndex(unpackSearchIndex((await response.json()) as PackedSearchIndex | SearchIndex));
      setError(null);
    } catch (cause) {
      setError(`Search index unavailable (${(cause as Error).message}).`);
    }
  }, [index, indexUrl]);

  useEffect(() => {
    setMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((value) => !value);
        return;
      }
      const target = event.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (!typing && event.key === "/" && !event.metaKey && !event.ctrlKey && !document.querySelector('[role="dialog"]')) {
        event.preventDefault();
        setOpen(true);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("everdoc:open-search", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("everdoc:open-search", onOpen);
    };
  }, []);

  useEffect(() => {
    if (open) void load();
    else setQuery("");
  }, [open, load]);

  const parsed = parseQuery(query);
  const groups: Group[] = useMemo(() => {
    const out: Group[] = [];
    const needle = parsed.text.toLowerCase();
    const jumps = parsed.prefix ? [] : switches.filter((item) => needle === "" || item.label.toLowerCase().includes(needle) || "channel switch compare".includes(needle));
    if (jumps.length > 0) out.push({ value: "Switch channel", items: jumps.map((item, position) => ({ key: `switch:${item.href}`, label: item.label, href: item.href, ...(item.detail ? { detail: item.detail } : {}), ...(position === 0 ? { shortcut: "C" } : {}) })) });
    if (!index) return out;
    for (const group of groupSearchResults(searchItems(index.items, query, 60), query)) {
      out.push({ value: TYPE_LABELS[group.t], items: group.items.map((item) => ({ key: `${item.t}:${item.h}:${item.n}`, label: item.n, href: item.h, item, ...(item.d ? { detail: item.d } : {}) })) });
    }
    return out;
  }, [index, query, parsed.prefix, parsed.text, switches]);

  const go = (href: string) => {
    setOpen(false);
    window.location.assign(/^(?:[a-z]+:|\/)/.test(href) ? href : `${index?.base ?? ""}${href}`);
  };

  const shortcut = mac ? "⌘" : "Ctrl";

  return (
    <CommandDialog open={open} onOpenChange={setOpen}>
      <CommandDialogTrigger render={<Button variant="outline" className="hidden w-56 justify-between font-normal text-muted-foreground md:inline-flex lg:w-64" aria-label="Search the docs" />}>
        <span className="inline-flex items-center gap-2">
          <SearchIcon />
          Search docs…
        </span>
        <KbdGroup>
          <Kbd>{shortcut}</Kbd>
          <Kbd className="aspect-square">K</Kbd>
        </KbdGroup>
      </CommandDialogTrigger>
      <CommandDialogTrigger render={<Button variant="ghost" size="icon" className="md:hidden" aria-label="Search the docs" />}>
        <SearchIcon />
      </CommandDialogTrigger>
      <CommandDialogPopup className="max-w-2xl">
        <Command items={groups} mode="none" value={query} onValueChange={(value: string) => setQuery(value)} itemToStringValue={(row) => (row as Row).label}>
          <CommandInput placeholder={`Search ${channelLabel}: entities, workspaces, flows, guides…`} />
          <CommandPanel className="max-h-[min(28rem,60vh)]">
            {error ? <p className="px-5 py-6 text-center text-muted-foreground text-sm">{error}</p> : null}
            {!index && !error ? <p className="px-5 py-6 text-center text-muted-foreground text-sm">Loading the search index…</p> : null}
            <CommandEmpty>
              {index ? (
                <span className="text-muted-foreground text-sm">
                  No match for “{parsed.text}”. Try a prefix like <code className="font-mono">rpc</code>, <code className="font-mono">env</code>, or <code className="font-mono">flow</code>.
                </span>
              ) : null}
            </CommandEmpty>
            <CommandList>
              {(group: Group) => (
                <Fragment key={group.value}>
                  <CommandGroup items={group.items}>
                    <CommandGroupLabel>{group.value}</CommandGroupLabel>
                    <CommandCollection>
                      {(row: Row) => (
                        <CommandItem key={row.key} value={row} onClick={() => go(row.href)} className="gap-2.5">
                          <span className="flex w-[4.75rem] shrink-0">{row.item ? badge(row.item) : <ArrowRightLeftIcon className="size-4 text-muted-foreground" />}</span>
                          <span className={row.item && (row.item.t === "e" || row.item.t === "w") ? "min-w-0 shrink truncate font-mono text-[0.8125rem]" : "min-w-0 shrink truncate"}>{row.label}</span>
                          {row.item?.m ? (
                            <span className="ft-mat" data-maturity={row.item.m}>
                              {FLAG_MATURITY_LABEL[row.item.m]}
                            </span>
                          ) : null}
                          {row.detail ? <span className="ms-auto min-w-0 max-w-[45%] truncate text-muted-foreground text-xs">{row.detail}</span> : null}
                          {row.shortcut ? <CommandShortcut className={row.detail ? "ms-2" : undefined}>{row.shortcut}</CommandShortcut> : null}
                        </CommandItem>
                      )}
                    </CommandCollection>
                  </CommandGroup>
                  <CommandSeparator />
                </Fragment>
              )}
            </CommandList>
          </CommandPanel>
          <CommandFooter>
            <div className="flex min-w-0 items-center gap-4">
              <div className="flex items-center gap-2">
                <KbdGroup>
                  <Kbd>
                    <ArrowUpIcon />
                  </Kbd>
                  <Kbd>
                    <ArrowDownIcon />
                  </Kbd>
                </KbdGroup>
                <span>Navigate</span>
              </div>
              <div className="flex items-center gap-2">
                <Kbd>
                  <CornerDownLeftIcon />
                </Kbd>
                <span>Open</span>
              </div>
              <div className="hidden min-w-0 items-center gap-1 sm:flex">
                {PREFIX_HINTS.filter((prefix) => SEARCH_PREFIXES[prefix]).slice(0, 6).map((prefix) => (
                  <button key={prefix} type="button" className="cursor-pointer rounded-sm px-1 font-mono text-muted-foreground/72 transition-colors hover:bg-accent hover:text-foreground" onClick={() => setQuery(`${prefix} `)} title={`Only ${SEARCH_PREFIXES[prefix]?.label}`}>
                    {prefix}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Kbd>Esc</Kbd>
              <span>Close</span>
            </div>
          </CommandFooter>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
