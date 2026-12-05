import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { DiffBadge, SourceLink } from "../components/site.js";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "../components/ui/accordion.js";
import { Badge } from "../components/ui/badge.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import { envGrouping, unpackEnvData, type EnvData, type EnvRow } from "../lib/env-data.js";
import { SearchInput } from "./filters.js";

export type { EnvRow } from "../lib/env-data.js";

export interface EnvTableProps {
  /** `/<channel>/data/env.json`, fetched once the island hydrates. */
  dataUrl: string;
  /** Number of variables (shown before the data arrives). */
  total: number;
  /** Server-rendered outline (group headers and every variable as an anchor), shown until the data loads. */
  children?: ReactNode;
}

type Mode = "prefix" | "owner" | "flat";
type Filter = "all" | "required" | "runtime" | "build";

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
                  <SourceLink key={`${reader.label}-${index}`} link={{ ...reader, label: reader.label.split("/").slice(-2).join("/") }} className="max-w-56" />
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
 * one flat table; searchable and filterable by required and read phase. The rows load from
 * `env.json` when the island hydrates; until then the server-rendered outline stands in. Collapsed
 * groups stay in the DOM (`hidden="until-found"`), so find-in-page and `#anchor` links reach every variable.
 */
export default function EnvTable({ dataUrl, total, children }: EnvTableProps) {
  const [rows, setRows] = useState<EnvRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [mode, setMode] = useState<Mode>("prefix");
  const [open, setOpen] = useState<string[]>([]);

  useEffect(() => {
    let live = true;
    fetch(dataUrl)
      .then((response) => {
        if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
        return response.json() as Promise<EnvData>;
      })
      .then((data) => live && setRows(unpackEnvData(data)))
      .catch((cause: Error) => live && setError(`Could not load the variables (${cause.message}); the outline below lists them all.`));
    return () => {
      live = false;
    };
  }, [dataUrl]);

  const all = rows ?? [];
  // Groups are computed over every variable, so filtering never moves a variable to another group.
  const { groupOf, order } = useMemo(() => envGrouping(all, mode === "flat" ? "prefix" : mode), [all, mode]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return all.filter(
      (row) =>
        (filter === "all" || (filter === "required" ? row.required : row.phase === filter || row.phase === "both")) &&
        (needle === "" || row.name.toLowerCase().includes(needle) || (row.description ?? "").toLowerCase().includes(needle) || row.readers.some((reader) => reader.label.toLowerCase().includes(needle))),
    );
  }, [all, query, filter]);
  const groups = useMemo(() => {
    if (mode === "flat") return [];
    const byTitle = new Map<string, EnvRow[]>();
    for (const row of filtered) byTitle.set(groupOf(row), [...(byTitle.get(groupOf(row)) ?? []), row]);
    return order.filter((title) => byTitle.has(title)).map((title) => ({ title, rows: byTitle.get(title) as EnvRow[] }));
  }, [filtered, order, mode, groupOf]);

  // A search opens every group with a match; clearing it restores what was open before.
  const searching = query.trim() !== "";
  const openValue = searching ? groups.map((group) => group.title) : open;

  // `#VARIABLE` links (search results, other pages) open the group holding the variable once the rows are in.
  const reveal = useCallback(() => {
    const anchor = decodeURIComponent(window.location.hash.slice(1));
    const row = rows?.find((candidate) => candidate.anchor === anchor);
    if (!row) return;
    setOpen((current) => (current.includes(groupOf(row)) ? current : [...current, groupOf(row)]));
    requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView({ block: "center" })));
  }, [rows, groupOf]);
  useEffect(() => {
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [reveal]);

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
        <SearchInput className="lg:w-64" value={query} onChange={setQuery} placeholder={`Search ${total} variables`} label="Search variables" />
        <ToggleGroup size="sm" variant="outline" value={[filter]} onValueChange={(value) => value.length > 0 && setFilter(value[0] as Filter)} aria-label="Filter variables">
          {filters.map(([value, label]) => (
            <ToggleGroupItem key={value} value={value} className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <span className="px-1.5 text-muted-foreground text-xs tabular-nums lg:ms-auto">
          {!rows ? (error ? "Outline" : "Loading…") : mode === "flat" ? `${filtered.length} shown` : `${filtered.length} in ${groups.length} group${groups.length === 1 ? "" : "s"}`}
        </span>
      </div>
      <FramePanel className="p-0">
        {!rows ? (
          <div aria-busy={!error}>
            {error ? <p className="border-b px-4 py-3 text-muted-foreground text-sm">{error}</p> : null}
            {children}
          </div>
        ) : filtered.length === 0 ? (
          <Empty className="py-10">
            <EmptyHeader>
              <EmptyTitle>No variable matches</EmptyTitle>
              <EmptyDescription>Clear the search or filter to see all {total} variables.</EmptyDescription>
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
                <AccordionItem key={group.title} value={group.title} className="cv-auto">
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
