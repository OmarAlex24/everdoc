import { useCallback, useEffect, useMemo, useState } from "react";
import { DiffBadge, SourceLink } from "../components/site.js";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "../components/ui/accordion.js";
import { Badge } from "../components/ui/badge.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { OTHER_GROUP, prefixGroups } from "../lib/grouping.js";
import type { DiffMark } from "../lib/protocol.js";
import { SearchInput } from "./filters.js";

export interface EnvRow {
  name: string;
  anchor: string;
  phase: "runtime" | "build" | "both";
  via: string;
  required: boolean;
  default?: string;
  secret: boolean;
  workspace?: string;
  workspaceHref?: string;
  /** Owning package family (e.g. `provider-*`) or workspace, for grouping. */
  owner?: string;
  description?: string;
  readers: Array<{ label: string; href?: string; title?: string }>;
  readerTotal: number;
  mark?: DiffMark;
}

export interface EnvTableProps {
  rows: EnvRow[];
}

type Mode = "prefix" | "owner" | "flat";
type Filter = "all" | "required" | "runtime" | "build";
const NO_OWNER = "Repository";

function EnvRowsTable({ rows, showWorkspace }: { rows: EnvRow[]; showWorkspace: boolean }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="ps-4">Variable</TableHead>
          <TableHead>Phase</TableHead>
          <TableHead>Required</TableHead>
          <TableHead>Default</TableHead>
          {showWorkspace ? <TableHead>Workspace</TableHead> : null}
          <TableHead className="pe-4">Read at</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.anchor} id={row.anchor} className="scroll-m-24 align-top">
            <TableCell className="min-w-64 max-w-[26rem] whitespace-normal ps-4 align-top">
              <div className="flex flex-wrap items-center gap-1.5">
                {row.mark ? <DiffBadge mark={row.mark} /> : null}
                <a className="font-medium font-mono text-[0.8125rem] [overflow-wrap:anywhere] hover:underline hover:underline-offset-4" href={`#${row.anchor}`}>
                  {row.name}
                </a>
                {row.secret ? <Badge variant="warning">secret</Badge> : null}
              </div>
              {row.description ? <div className="mt-1 text-muted-foreground text-xs leading-snug">{row.description}</div> : null}
            </TableCell>
            <TableCell className="align-top">
              <Badge variant="outline" title={`read via ${row.via}`}>
                {row.phase === "both" ? "runtime + build" : row.phase === "build" ? "build-time" : "runtime"}
              </Badge>
              <div className="mt-1 font-mono text-[11px] text-muted-foreground">{row.via}</div>
            </TableCell>
            <TableCell className="align-top">{row.required ? <Badge variant="error">required</Badge> : <span className="text-muted-foreground text-xs">optional</span>}</TableCell>
            <TableCell className="max-w-48 whitespace-normal align-top">{row.default !== undefined ? <code className="break-all rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs">{row.default}</code> : <span className="text-muted-foreground">—</span>}</TableCell>
            {showWorkspace ? (
              <TableCell className="align-top">
                {row.workspaceHref ? (
                  <a className="text-sm hover:underline hover:underline-offset-4" href={row.workspaceHref}>
                    {row.workspace}
                  </a>
                ) : (
                  <span className="text-muted-foreground">{row.workspace ?? ""}</span>
                )}
              </TableCell>
            ) : null}
            <TableCell className="pe-4 align-top">
              <div className="flex flex-col gap-1">
                {row.readers.map((reader, index) => (
                  <SourceLink key={`${reader.label}-${index}`} link={reader} className="max-w-56" />
                ))}
                {row.readerTotal > row.readers.length ? <span className="text-muted-foreground text-xs">+{row.readerTotal - row.readers.length} more</span> : null}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * Environment variables, grouped by shared name prefix (default) or owning workspace/family, or as
 * one flat table; searchable and filterable by required and read phase. Collapsed groups stay in
 * the DOM (`hidden="until-found"`), so find-in-page and `#anchor` links reach every variable.
 */
export default function EnvTable({ rows }: EnvTableProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [mode, setMode] = useState<Mode>("prefix");
  const [open, setOpen] = useState<string[]>([]);

  // Groups are computed over every variable, so filtering never moves a variable to another group.
  const prefixOf = useMemo(() => {
    const out = new Map<string, string>();
    for (const group of prefixGroups(rows.map((row) => row.name))) for (const name of group.names) out.set(name, group.title);
    return out;
  }, [rows]);
  const order = useMemo(() => {
    const titles = mode === "prefix" ? rows.map((row) => prefixOf.get(row.name) ?? OTHER_GROUP) : rows.map((row) => row.owner ?? NO_OWNER);
    const sizes = new Map<string, number>();
    for (const title of titles) sizes.set(title, (sizes.get(title) ?? 0) + 1);
    const last = mode === "prefix" ? OTHER_GROUP : NO_OWNER;
    return [...sizes].sort((a, b) => Number(a[0] === last) - Number(b[0] === last) || b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([title]) => title);
  }, [rows, mode, prefixOf]);
  const groupOf = useCallback((row: EnvRow) => (mode === "prefix" ? (prefixOf.get(row.name) ?? OTHER_GROUP) : (row.owner ?? NO_OWNER)), [mode, prefixOf]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(
      (row) =>
        (filter === "all" || (filter === "required" ? row.required : row.phase === filter || row.phase === "both")) &&
        (needle === "" || row.name.toLowerCase().includes(needle) || (row.description ?? "").toLowerCase().includes(needle) || row.readers.some((reader) => (reader.title ?? reader.label).toLowerCase().includes(needle))),
    );
  }, [rows, query, filter]);
  const groups = useMemo(() => {
    if (mode === "flat") return [];
    const byTitle = new Map<string, EnvRow[]>();
    for (const row of filtered) byTitle.set(groupOf(row), [...(byTitle.get(groupOf(row)) ?? []), row]);
    return order.filter((title) => byTitle.has(title)).map((title) => ({ title, rows: byTitle.get(title) as EnvRow[] }));
  }, [filtered, order, mode, groupOf]);

  // A search opens every group with a match; clearing it restores what was open before.
  const searching = query.trim() !== "";
  const openValue = searching ? groups.map((group) => group.title) : open;

  // `#VARIABLE` links (search results, other pages) open the group holding the variable.
  useEffect(() => {
    const reveal = () => {
      const anchor = decodeURIComponent(window.location.hash.slice(1));
      const row = rows.find((candidate) => candidate.anchor === anchor);
      if (!row) return;
      setOpen((current) => (current.includes(groupOf(row)) ? current : [...current, groupOf(row)]));
      requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView({ block: "center" })));
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [rows, groupOf]);

  const filters: Array<[Filter, string]> = [
    ["all", "All"],
    ["required", "Required"],
    ["runtime", "Runtime"],
    ["build", "Build-time"],
  ];

  return (
    <Frame>
      <div className="flex flex-col gap-2 p-1.5 lg:flex-row lg:flex-wrap lg:items-center">
        <Tabs value={mode} onValueChange={(value) => setMode(value as Mode)}>
          <TabsList size="sm" className="bg-background shadow-xs/5 dark:bg-input/32">
            <TabsTab value="prefix">By prefix</TabsTab>
            <TabsTab value="owner">By workspace</TabsTab>
            <TabsTab value="flat">Flat</TabsTab>
          </TabsList>
        </Tabs>
        <SearchInput className="lg:w-64" value={query} onChange={setQuery} placeholder={`Search ${rows.length} variables`} label="Search variables" />
        <ToggleGroup size="sm" variant="outline" value={[filter]} onValueChange={(value) => value.length > 0 && setFilter(value[0] as Filter)} aria-label="Filter variables">
          {filters.map(([value, label]) => (
            <ToggleGroupItem key={value} value={value} className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <span className="px-1.5 text-muted-foreground text-xs tabular-nums lg:ms-auto">
          {mode === "flat" ? `${filtered.length} shown` : `${filtered.length} in ${groups.length} group${groups.length === 1 ? "" : "s"}`}
        </span>
      </div>
      <FramePanel className="p-0">
        {filtered.length === 0 ? (
          <Empty className="py-10">
            <EmptyHeader>
              <EmptyTitle>No variable matches</EmptyTitle>
              <EmptyDescription>Clear the search or filter to see all {rows.length} variables.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : mode === "flat" ? (
          <EnvRowsTable rows={filtered} showWorkspace />
        ) : (
          <Accordion multiple value={openValue} onValueChange={(value) => !searching && setOpen(value as string[])}>
            {groups.map((group) => {
              const required = group.rows.filter((row) => row.required).length;
              const build = group.rows.filter((row) => row.phase !== "runtime").length;
              const owners = new Set(group.rows.map((row) => row.workspace).filter(Boolean));
              return (
                <AccordionItem key={group.title} value={group.title}>
                  <AccordionTrigger className="items-center px-4 py-3 hover:bg-accent/48 hover:no-underline">
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span className="font-medium font-mono text-[0.8125rem]">{group.title}</span>
                      <Badge variant="secondary" className="tabular-nums">
                        {group.rows.length}
                      </Badge>
                      {required > 0 ? (
                        <Badge variant="error" className="tabular-nums">
                          {required} required
                        </Badge>
                      ) : null}
                      {build > 0 ? (
                        <Badge variant="outline" className="tabular-nums">
                          {build} build-time
                        </Badge>
                      ) : null}
                      {mode === "prefix" && owners.size > 0 ? (
                        <span className="truncate font-normal text-muted-foreground text-xs">
                          {[...owners].slice(0, 3).join(", ")}
                          {owners.size > 3 ? ` +${owners.size - 3}` : ""}
                        </span>
                      ) : null}
                    </span>
                  </AccordionTrigger>
                  <AccordionPanel keepMounted hiddenUntilFound className="pb-0">
                    <div className="border-t bg-muted/24">
                      <EnvRowsTable rows={group.rows} showWorkspace={mode === "prefix"} />
                    </div>
                  </AccordionPanel>
                </AccordionItem>
              );
            })}
          </Accordion>
        )}
      </FramePanel>
    </Frame>
  );
}
