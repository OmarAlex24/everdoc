/** `/insights`: bug hotspots, co-change pairs, orphan contracts, and layer violations in coss Tabs. */
import { FileCode2Icon, GitPullRequestIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "../components/ui/badge.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../components/ui/tabs.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import type { CommitLink, HotspotRow, InsightsModel } from "../lib/insights.js";
import type { LinkRef } from "../lib/types.js";
import { cn } from "../lib/utils.js";

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

function Link({ link, mono = true, className }: { link: LinkRef; mono?: boolean; className?: string }) {
  const classes = cn("min-w-0 break-all", mono && "font-mono text-[0.8125rem]", link.href && "underline decoration-foreground/16 underline-offset-4 transition-colors hover:decoration-foreground/64", className);
  if (!link.href) return <span className={classes}>{link.label}</span>;
  const external = /^https?:/.test(link.href);
  return (
    <a href={link.href} className={classes} {...(external ? { target: "_blank", rel: "noopener" } : {})}>
      {link.label}
    </a>
  );
}

function Commits({ samples }: { samples: CommitLink[] }) {
  if (samples.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {samples.map((sample) => (
        <Badge key={`${sample.label}-${sample.date}`} variant="outline" className="gap-1 font-mono text-muted-foreground" render={sample.href ? <a href={sample.href} target="_blank" rel="noopener" title={`${sample.title} (${sample.date})`} /> : undefined} title={`${sample.title} (${sample.date})`}>
          {sample.label.startsWith("#") ? <GitPullRequestIcon /> : null}
          {sample.label}
        </Badge>
      ))}
    </span>
  );
}

function None({ title, children }: { title: string; children: string }) {
  return (
    <Empty className="py-10">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function HotspotTable({ rows, label }: { rows: HotspotRow[]; label: string }) {
  if (rows.length === 0) return <None title="No hotspots">Nothing absorbed repeated fixes or reverts in the analyzed commits.</None>;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{label}</TableHead>
          <TableHead className="text-end">Fixes</TableHead>
          <TableHead className="max-sm:hidden text-end">Commits</TableHead>
          <TableHead className="max-md:hidden text-end">Fix density</TableHead>
          <TableHead className="max-lg:hidden">Recent fixes</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id}>
            <TableCell className="max-w-md whitespace-normal">
              <div className="flex flex-col gap-1">
                <span className="flex items-start gap-1.5">
                  {row.kind ? null : <FileCode2Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/72" />}
                  <Link link={{ label: row.label, ...(row.href ? { href: row.href } : {}) }} mono={row.mono} />
                </span>
                <span className="flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
                  {row.kind ? <Badge variant="outline">{row.kind}</Badge> : null}
                  {row.workspace ? <Link link={row.workspace} className="text-xs" /> : null}
                  {row.revertCount > 0 ? (
                    <Badge variant="error" className="gap-1">
                      <RotateCcwIcon />
                      {row.revertCount} {row.revertCount === 1 ? "revert" : "reverts"}
                    </Badge>
                  ) : null}
                  {row.followUpFixes > 0 ? <Badge variant="warning">{row.followUpFixes} follow-up {row.followUpFixes === 1 ? "fix" : "fixes"}</Badge> : null}
                </span>
              </div>
            </TableCell>
            <TableCell className="text-end font-semibold tabular-nums">{row.fixCount}</TableCell>
            <TableCell className="max-sm:hidden text-end text-muted-foreground tabular-nums">{row.totalCommits}</TableCell>
            <TableCell className="max-md:hidden text-end tabular-nums">{percent(row.fixDensity)}</TableCell>
            <TableCell className="max-lg:hidden">
              <Commits samples={row.samples} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

type HotspotScope = "files" | "workspaces" | "entities";

export default function InsightsTabs({ model }: { model: InsightsModel }) {
  const [scope, setScope] = useState<HotspotScope>("files");
  const hidden = model.coChanges.filter((pair) => pair.hidden).length;
  const tabs = [
    { value: "hotspots", label: "Bug hotspots", count: model.files.length },
    { value: "co-change", label: "Hidden coupling", count: hidden },
    { value: "orphans", label: "Orphan contracts", count: model.orphans.length },
    { value: "layers", label: "Layer violations", count: model.violations.length },
  ];
  const scopes: Array<{ value: HotspotScope; label: string; count: number }> = [
    { value: "files", label: "Files", count: model.files.length },
    { value: "workspaces", label: "Workspaces", count: model.workspaces.length },
    { value: "entities", label: "Entities", count: model.entities.length },
  ];
  return (
    <Tabs defaultValue="hotspots" className="gap-4">
      <div className="-mx-1 overflow-x-auto px-1 pb-1">
        <TabsList>
          {tabs.map((tab) => (
            <TabsTab key={tab.value} value={tab.value} className="gap-1.5">
              {tab.label}
              <span className="text-muted-foreground/72 text-xs tabular-nums">{tab.count}</span>
            </TabsTab>
          ))}
        </TabsList>
      </div>

      <TabsPanel value="hotspots" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-2xl text-muted-foreground text-sm">Ranked by fix commits, then reverts and total commits. A follow-up fix lands within 48 hours of an earlier fix or revert of the same target.</p>
          <ToggleGroup size="sm" variant="outline" value={[scope]} onValueChange={(value) => value.length > 0 && setScope(value[0] as HotspotScope)} aria-label="Hotspot scope">
            {scopes.map((item) => (
              <ToggleGroupItem key={item.value} value={item.value} className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
                {item.label}
                <span className="text-muted-foreground/72 tabular-nums">{item.count}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        <Frame>
          <FramePanel className="p-0">
            <HotspotTable rows={model[scope]} label={scope === "files" ? "File" : scope === "workspaces" ? "Workspace" : "Entity"} />
          </FramePanel>
        </Frame>
      </TabsPanel>

      <TabsPanel value="co-change" className="flex flex-col gap-3">
        <p className="max-w-3xl text-muted-foreground text-sm">Files and workspaces changed together in at least 3 commits, with confidence of 50% or more (shared commits ÷ commits of the less-changed side). Hidden pairs have no static import or dependency between them, so the coupling is invisible in the code.</p>
        <Frame>
          <FramePanel className="p-0">
            {model.coChanges.length === 0 ? (
              <None title="No co-change pairs">No two files changed together often enough in the analyzed commits.</None>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Changed together</TableHead>
                    <TableHead className="text-end">Commits</TableHead>
                    <TableHead className="text-end">Confidence</TableHead>
                    <TableHead className="max-lg:hidden">Shared commits</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[...model.coChanges].sort((a, b) => Number(b.hidden) - Number(a.hidden)).map((pair) => (
                    <TableRow key={`${pair.a.label}\0${pair.b.label}`}>
                      <TableCell className="max-w-xl whitespace-normal">
                        <div className="flex flex-col gap-1">
                          <Link link={pair.a} />
                          <Link link={pair.b} />
                          <span className="flex gap-1.5">
                            {pair.hidden ? <Badge variant="warning">Hidden coupling</Badge> : <Badge variant="secondary">{pair.scope === "file" ? "Imports" : "Depends"}</Badge>}
                            {pair.scope === "workspace" ? <Badge variant="outline">Workspaces</Badge> : null}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-end tabular-nums">
                        <span className="font-semibold">{pair.together}</span>
                        <span className="text-muted-foreground">/{pair.base}</span>
                      </TableCell>
                      <TableCell className="text-end">
                        <Badge variant={pair.confidence >= 0.8 ? "info" : "secondary"} className="tabular-nums">
                          {percent(pair.confidence)}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-lg:hidden">
                        <Commits samples={pair.samples} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </FramePanel>
        </Frame>
      </TabsPanel>

      <TabsPanel value="orphans" className="flex flex-col gap-3">
        <p className="max-w-3xl text-muted-foreground text-sm">RPCs and IPC channels with no handler, or a handler that nothing in the repository calls; HTTP routes and MCP tools with no handler. IPC channels pushed from the main process to the renderer are expected to have no handler and are left out.</p>
        <Frame>
          <FramePanel className="p-0">
            {model.orphans.length === 0 ? (
              <None title="No orphan contracts">Every contract has a handler, and every handled RPC and IPC channel has a caller.</None>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Contract</TableHead>
                    <TableHead>Problem</TableHead>
                    <TableHead className="max-sm:hidden text-end">Handlers</TableHead>
                    <TableHead className="max-sm:hidden text-end">Callers</TableHead>
                    <TableHead className="max-lg:hidden">Defined in</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {model.orphans.map((orphan) => (
                    <TableRow key={orphan.entity.label + orphan.kind}>
                      <TableCell className="max-w-sm whitespace-normal">
                        <div className="flex flex-col gap-1">
                          <Link link={orphan.entity} />
                          <span className="flex gap-1.5 text-muted-foreground text-xs">
                            <Badge variant="outline">{orphan.kind}</Badge>
                            {orphan.workspace ? <Link link={orphan.workspace} className="text-xs" /> : null}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant={orphan.reason === "no-handler" ? "error" : "warning"}>{orphan.reason === "no-handler" ? "No handler" : "No callers"}</Badge>
                      </TableCell>
                      <TableCell className="max-sm:hidden text-end tabular-nums">{orphan.handlers}</TableCell>
                      <TableCell className="max-sm:hidden text-end tabular-nums">{orphan.callers}</TableCell>
                      <TableCell className="max-lg:hidden max-w-xs whitespace-normal">{orphan.source ? <Link link={orphan.source} className="text-muted-foreground text-xs" /> : null}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </FramePanel>
        </Frame>
      </TabsPanel>

      <TabsPanel value="layers" className="flex flex-col gap-3">
        <p className="max-w-3xl text-muted-foreground text-sm">Workspace edges that point up the layer stack. Layers come from roles: apps and CLIs, then adapters, then libraries, then contracts. Dependencies should only point down.</p>
        <Frame>
          <FramePanel className="p-0">
            {model.violations.length === 0 ? (
              <None title="No layer violations">Every workspace dependency points down the layer stack.</None>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>From</TableHead>
                    <TableHead>Imports</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {model.violations.map((violation) => (
                    <TableRow key={`${violation.from.label}\0${violation.to.label}`}>
                      <TableCell className="whitespace-normal">
                        <span className="flex flex-wrap items-center gap-2">
                          <Link link={violation.from} />
                          <Badge variant="outline">{violation.fromRole}</Badge>
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-normal">
                        <span className="flex flex-wrap items-center gap-2">
                          <Link link={violation.to} />
                          <Badge variant="error">{violation.toRole}</Badge>
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </FramePanel>
        </Frame>
      </TabsPanel>
    </Tabs>
  );
}
