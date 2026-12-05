import { useMemo, useState } from "react";
import { DiffBadge, SourceLink } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { Switch } from "../components/ui/switch.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import type { DiffMark } from "../lib/protocol.js";
import { FilterSelect, SearchInput } from "./filters.js";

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
  description?: string;
  readers: Array<{ label: string; href?: string; title?: string }>;
  readerTotal: number;
  mark?: DiffMark;
}

export interface EnvTableProps {
  rows: EnvRow[];
}

/** Filterable environment variable table: read phase, required, defaults, and reader locations. */
export default function EnvTable({ rows }: EnvTableProps) {
  const [query, setQuery] = useState("");
  const [phase, setPhase] = useState("all");
  const [required, setRequired] = useState(false);
  const [workspace, setWorkspace] = useState("all");
  const workspaces = useMemo(() => [...new Set(rows.map((row) => row.workspace).filter((name): name is string => !!name))].sort(), [rows]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(
      (row) =>
        (phase === "all" || row.phase === phase || row.phase === "both") &&
        (!required || row.required) &&
        (workspace === "all" || row.workspace === workspace) &&
        (needle === "" || row.name.toLowerCase().includes(needle) || (row.description ?? "").toLowerCase().includes(needle) || row.readers.some((reader) => reader.label.toLowerCase().includes(needle))),
    );
  }, [rows, query, phase, required, workspace]);

  return (
    <div className="flex flex-col gap-4">
      <Frame>
        <div className="flex flex-col gap-2 p-1.5 lg:flex-row lg:flex-wrap lg:items-center">
          <SearchInput className="lg:w-64" value={query} onChange={setQuery} placeholder={`Filter ${rows.length} variables`} label="Filter variables" />
          <ToggleGroup size="sm" variant="outline" value={[phase]} onValueChange={(value) => value.length > 0 && setPhase(String(value[0]))} aria-label="Read phase">
            <ToggleGroupItem value="all" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
              All
            </ToggleGroupItem>
            <ToggleGroupItem value="runtime" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
              Runtime
            </ToggleGroupItem>
            <ToggleGroupItem value="build" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
              Build-time
            </ToggleGroupItem>
          </ToggleGroup>
          <label className="flex cursor-pointer select-none items-center gap-2 px-1.5 text-muted-foreground text-xs">
            <Switch checked={required} onCheckedChange={setRequired} />
            <span className={required ? "text-foreground" : undefined}>Required only</span>
          </label>
          {workspaces.length > 1 ? <FilterSelect label="Workspace" value={workspace} onChange={setWorkspace} items={[{ value: "all", label: "All workspaces" }, ...workspaces.map((name) => ({ value: name, label: name }))]} /> : null}
          <span className="px-1.5 text-muted-foreground text-xs tabular-nums lg:ms-auto">{filtered.length} shown</span>
        </div>
        <FramePanel className="p-0">
          {filtered.length === 0 ? (
            <Empty className="py-10">
              <EmptyHeader>
                <EmptyTitle>No variable matches</EmptyTitle>
                <EmptyDescription>Clear the filters to see all {rows.length} variables.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="ps-4">Variable</TableHead>
                  <TableHead>Phase</TableHead>
                  <TableHead>Required</TableHead>
                  <TableHead>Default</TableHead>
                  <TableHead>Workspace</TableHead>
                  <TableHead className="pe-4">Read at</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((row) => (
                  <TableRow key={row.anchor} id={row.anchor} className="scroll-m-20 align-top">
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
                    <TableCell className="align-top">
                      {row.workspaceHref ? (
                        <a className="text-sm hover:underline hover:underline-offset-4" href={row.workspaceHref}>
                          {row.workspace}
                        </a>
                      ) : (
                        <span className="text-muted-foreground">{row.workspace ?? ""}</span>
                      )}
                    </TableCell>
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
          )}
        </FramePanel>
      </Frame>
    </div>
  );
}
