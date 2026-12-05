import type { CliCommandEntity, HttpRouteEntity, RouteEntity, RpcEntity } from "@everdoc/ir";
import { TerminalIcon } from "lucide-react";
import { DiffBadge, KindBadge, Meter, ProtocolDot, SectionHeader, SourceLink } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from "../components/ui/card.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FrameHeader, FramePanel, FrameTitle, FrameDescription } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import type { ChannelContext } from "../lib/context.js";
import { changeMark, kindDeltas } from "../lib/diff.js";
import { sourceLink } from "../lib/graph.js";
import type { EntityGroup } from "../lib/grouping.js";
import { entityProtocol } from "../lib/protocol.js";
import { REFERENCE_SECTIONS, sectionCounts } from "../lib/routes.js";
import { envGrouping, type EnvRow } from "../lib/env-data.js";
import { cn } from "../lib/utils.js";

const BLURBS: Record<string, string> = {
  cli: "Commands, subcommands, flags, defaults, and the env vars they read.",
  env: "Every variable read at runtime or build time, with defaults and reader locations.",
  rpc: "Methods grouped by namespace with input, output, and error shapes and their wiring.",
  http: "Routes by method and path, with handlers and payload shapes.",
  ipc: "Channels between processes, grouped by namespace and direction.",
  mcp: "MCP tools, resources, and prompts the project serves.",
  routes: "UI routes and layouts per app.",
  events: "Events on buses and emitters, with emitters and subscribers.",
  processes: "External programs the code spawns.",
  config: "Configuration files and their shapes.",
  schemas: "Data schemas grouped by owning workspace, one anchor per schema.",
};

function ChangeCell({ ctx, id }: { ctx: ChannelContext; id: string }) {
  const change = ctx.changes.get(id);
  return change ? <DiffBadge mark={changeMark(change)} title={change.reasons[0] ?? change.op} /> : null;
}

/** `/reference`: one card per reference section with counts and deltas. */
export function ReferenceIndex({ ctx }: { ctx: ChannelContext }) {
  const counts = sectionCounts(ctx);
  const deltas = kindDeltas(ctx.headDiff);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {REFERENCE_SECTIONS.filter((section) => !section.optional || (counts.get(section.kind) ?? 0) > 0).map((section) => {
        const protocol = entityProtocol(section.kinds[0] as string);
        let added = 0;
        let removed = 0;
        let modified = 0;
        for (const kind of section.kinds) {
          const delta = deltas.get(kind);
          if (delta) {
            added += delta.added;
            removed += delta.removed;
            modified += delta.modified;
          }
        }
        return (
          <a key={section.kind} href={ctx.url(section.sub)} className="group flex flex-col gap-2 rounded-xl border bg-background p-4 shadow-xs/5 transition-colors hover:bg-accent/40">
            <span className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 font-semibold text-sm">
                <ProtocolDot protocol={protocol} />
                {section.label}
              </span>
              <span className="font-heading font-semibold text-lg tabular-nums">{(counts.get(section.kind) ?? 0).toLocaleString("en-US")}</span>
            </span>
            <span className="text-muted-foreground text-sm leading-snug">{BLURBS[section.kind] ?? ""}</span>
            {added + removed + modified > 0 ? (
              <span className="mt-auto flex flex-wrap items-center gap-1 pt-1">
                {added ? <Badge variant="success" size="sm">+{added}</Badge> : null}
                {modified ? <Badge variant="warning" size="sm">~{modified}</Badge> : null}
                {removed ? <Badge variant="secondary" size="sm">−{removed}</Badge> : null}
                <span className="text-muted-foreground text-xs">since {ctx.headDiff?.base.channel}</span>
              </span>
            ) : null}
          </a>
        );
      })}
    </div>
  );
}

export interface RpcNamespaceSummary {
  key: string;
  label: string;
  rpcs: RpcEntity[];
  streams: number;
  transports: string[];
}

/** `/reference/rpc`: namespace cards and a table of single-method namespaces. */
export function RpcIndex({ ctx, big, single }: { ctx: ChannelContext; big: RpcNamespaceSummary[]; single: RpcNamespaceSummary[] }) {
  return (
    <div className="flex flex-col gap-10">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {big.map((ns) => {
          const marks = ns.rpcs.map((rpc) => ctx.changes.get(rpc.id)).filter((change) => !!change);
          return (
            <a key={ns.key} href={ctx.url(`reference/rpc/${ns.key}`)} className="group flex flex-col gap-3 rounded-xl border bg-background p-4 shadow-xs/5 transition-colors hover:bg-accent/40">
              <span className="flex items-center justify-between gap-3">
                <span className="truncate font-mono font-semibold text-sm">{ns.label}</span>
                <Badge variant="secondary" className="tabular-nums">
                  {ns.rpcs.length}
                </Badge>
              </span>
              <span className="flex flex-wrap gap-1">
                {ns.rpcs.slice(0, 6).map((rpc) => (
                  <span key={rpc.id} className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {rpc.method.startsWith(`${ns.label}.`) ? rpc.method.slice(ns.label.length + 1) : rpc.method}
                  </span>
                ))}
                {ns.rpcs.length > 6 ? <span className="px-1 py-0.5 text-[11px] text-muted-foreground">+{ns.rpcs.length - 6}</span> : null}
              </span>
              <span className="mt-auto flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
                {ns.streams > 0 ? <span>{ns.streams} streaming</span> : null}
                {ns.transports.length > 0 ? <span>{ns.transports.join(", ")}</span> : null}
                {marks.length > 0 ? (
                  <span className="ms-auto flex gap-0.5">
                    {marks.slice(0, 6).map((change) => (
                      <DiffBadge key={change.id} mark={changeMark(change)} title={`${change.name}: ${change.reasons[0] ?? change.op}`} />
                    ))}
                  </span>
                ) : null}
              </span>
            </a>
          );
        })}
      </div>
      {single.length > 0 ? (
        <section className="flex flex-col gap-3">
          <SectionHeader id="top-level-methods" title="Top-level methods" description={`${single.length} namespaces with a single method`} />
          <Frame>
            <FramePanel className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="ps-4">Method</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead>Workspace</TableHead>
                    <TableHead className="w-12 pe-4" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {single.map((ns) => {
                    const rpc = ns.rpcs[0] as RpcEntity;
                    return (
                      <TableRow key={rpc.id}>
                        <TableCell className="ps-4">
                          <a className="font-mono text-[0.8125rem] hover:underline hover:underline-offset-4" href={ctx.entityHref(rpc.id)}>
                            {rpc.method}
                          </a>
                        </TableCell>
                        <TableCell>{rpc.stream ? <Badge variant="info">stream</Badge> : <span className="text-muted-foreground">request</span>}</TableCell>
                        <TableCell className="text-muted-foreground">{ctx.shortName(rpc.workspace) ?? ""}</TableCell>
                        <TableCell className="pe-4">
                          <ChangeCell ctx={ctx} id={rpc.id} />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </FramePanel>
          </Frame>
        </section>
      ) : null}
    </div>
  );
}

/** `/reference/http`: one table per leading path segment. */
export function HttpIndex({ ctx, groups }: { ctx: ChannelContext; groups: Array<{ key: string; routes: HttpRouteEntity[] }> }) {
  return (
    <div className="flex flex-col gap-8">
      {groups.map((group) => (
        <Frame key={group.key} id={`group-${group.key}`} className="scroll-m-20">
          <FrameHeader className="flex-row items-center justify-between gap-3 py-3">
            <FrameTitle className="font-mono">
              <a href={ctx.url(`reference/http/${group.key}`)} className="hover:underline hover:underline-offset-4">
                {group.key}
              </a>
            </FrameTitle>
            <FrameDescription>{group.routes.length} routes</FrameDescription>
          </FrameHeader>
          <FramePanel className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-24 ps-4">Method</TableHead>
                  <TableHead>Path</TableHead>
                  <TableHead>Workspace</TableHead>
                  <TableHead>Handler</TableHead>
                  <TableHead className="w-12 pe-4" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {group.routes.map((route) => (
                  <TableRow key={route.id}>
                    <TableCell className="ps-4">
                      <KindBadge protocol="http" label={route.method} className="font-mono" />
                    </TableCell>
                    <TableCell>
                      <a className="font-mono text-[0.8125rem] hover:underline hover:underline-offset-4" href={ctx.entityHref(route.id)}>
                        {route.path}
                      </a>
                      {route.description ? <div className="mt-1 whitespace-normal text-muted-foreground text-xs">{route.description}</div> : null}
                    </TableCell>
                    <TableCell className="text-muted-foreground">{ctx.shortName(route.workspace) ?? ""}</TableCell>
                    <TableCell className="max-w-72">
                      <SourceLink link={sourceLink(ctx, route.source)} />
                    </TableCell>
                    <TableCell className="pe-4">
                      <ChangeCell ctx={ctx} id={route.id} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </FramePanel>
        </Frame>
      ))}
    </div>
  );
}

/** `/reference/cli`: the command tree of every program. */
export function CliTree({ ctx, groups, total }: { ctx: ChannelContext; groups: EntityGroup[]; total: number }) {
  return (
    <Card>
      <CardHeader className="pb-4">
        <CardTitle className="flex items-center gap-2 text-base">
          <TerminalIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          Command tree
        </CardTitle>
        <CardDescription>{total} commands</CardDescription>
      </CardHeader>
      <CardPanel className="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-2">
        {groups.map((group) => (
          <ul key={group.title} className="flex flex-col gap-0.5 font-mono text-[0.8125rem]">
            {group.entities.map((entity) => {
              const command = (entity as CliCommandEntity).command;
              const flags = (entity as CliCommandEntity).flags.length;
              return (
                <li key={entity.id} className="flex items-baseline gap-2" style={{ paddingInlineStart: `${Math.max(0, command.length - 1) * 16}px` }}>
                  {command.length > 1 ? <span className="text-muted-foreground/48">└</span> : null}
                  <a className={cn("hover:underline hover:underline-offset-4", command.length === 1 && "font-semibold")} href={ctx.entityHref(entity.id)}>
                    {command[command.length - 1]}
                  </a>
                  {flags > 0 ? <span className="font-sans text-muted-foreground text-xs">{flags} flag{flags === 1 ? "" : "s"}</span> : null}
                </li>
              );
            })}
          </ul>
        ))}
      </CardPanel>
    </Card>
  );
}

/** `/reference/routes`: UI routes per app, in file-tree order. */
export function RoutesView({ ctx, groups, depth }: { ctx: ChannelContext; groups: Array<{ name: string; list: RouteEntity[] }>; depth: (route: RouteEntity) => number }) {
  if (groups.length === 0) {
    return (
      <Empty className="rounded-xl border border-dashed">
        <EmptyHeader>
          <EmptyTitle>No UI routes</EmptyTitle>
          <EmptyDescription>No UI routes were found in this snapshot.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <div className="flex flex-col gap-8">
      {groups.map((group) => (
        <Frame key={group.name} id={`app-${group.name.replace(/[^a-z0-9]+/gi, "-")}`} className="scroll-m-20">
          <FrameHeader className="flex-row items-center justify-between gap-3 py-3">
            <FrameTitle className="font-mono">{group.name}</FrameTitle>
            <FrameDescription>
              {group.list.length} routes{group.list[0]?.framework ? ` · ${group.list[0].framework}` : ""}
            </FrameDescription>
          </FrameHeader>
          <FramePanel className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="ps-4">Route</TableHead>
                  <TableHead>Path</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>File</TableHead>
                  <TableHead className="w-12 pe-4" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {group.list.map((route) => (
                  <TableRow key={route.id} id={ctx.plan.entities.get(route.id)?.anchor} className="scroll-m-20">
                    <TableCell className="ps-4">
                      <span className="font-mono text-[0.8125rem]" style={{ paddingInlineStart: `${depth(route) * 14}px` }}>
                        {route.name}
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-[0.8125rem]">
                      {route.path}
                      {route.params?.length ? <span className="text-muted-foreground"> ({route.params.map((param) => param.name).join(", ")})</span> : null}
                    </TableCell>
                    <TableCell>{route.layout ? <Badge variant="secondary">layout</Badge> : <KindBadge protocol="route" label="page" />}</TableCell>
                    <TableCell className="max-w-72">
                      <SourceLink link={sourceLink(ctx, route.source)} />
                    </TableCell>
                    <TableCell className="pe-4">
                      <ChangeCell ctx={ctx} id={route.id} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </FramePanel>
        </Frame>
      ))}
    </div>
  );
}

export interface SchemaOwner {
  owner: string;
  count: number;
  pages: Array<{ key: string; label: string; count: number; changed: number }>;
}

/** `/reference/schemas`: owners by size, each with its schema pages. */
export function SchemasIndex({ ctx, owners }: { ctx: ChannelContext; owners: SchemaOwner[] }) {
  const max = Math.max(1, ...owners.map((owner) => owner.count));
  return (
    <Frame>
      {owners.map((owner) => (
        <FramePanel key={owner.owner} className="flex flex-col gap-3 py-4">
          <div className="flex items-center gap-4">
            <span className="min-w-0 flex-1 truncate font-mono font-semibold text-sm">{owner.owner}</span>
            <Meter className="hidden w-40 sm:flex" parts={[{ value: owner.count, className: "bg-foreground/40" }, { value: max - owner.count, className: "" }]} label={`${owner.count} schemas`} />
            <span className="w-14 text-right text-muted-foreground text-sm tabular-nums">{owner.count.toLocaleString("en-US")}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {owner.pages.map((page) => (
              <a key={page.key} href={ctx.url(`reference/schemas/${page.key}`)} className="inline-flex h-7 items-center gap-1.5 rounded-md border bg-background px-2 font-mono text-xs shadow-xs/5 transition-colors hover:bg-accent">
                {page.label.split("/").slice(1).join("/") || page.label}
                <span className="text-muted-foreground tabular-nums">{page.count}</span>
                {page.changed > 0 ? <Badge variant="warning" size="sm" title={`${page.changed} changed since ${ctx.headDiff?.base.channel}`}>~{page.changed}</Badge> : null}
              </a>
            ))}
          </div>
        </FramePanel>
      ))}
    </Frame>
  );
}

/** Note listing env vars removed since the base channel. */
export function RemovedNote({ names, base }: { names: string[]; base: string | undefined }) {
  if (names.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-muted/32 px-4 py-3 text-sm">
      <DiffBadge mark="removed" label />
      <span className="text-muted-foreground">since {base}:</span>
      {names.map((name) => (
        <code key={name} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs line-through decoration-muted-foreground/48">
          {name}
        </code>
      ))}
    </div>
  );
}


/**
 * Server-rendered outline of the environment reference: every prefix group with its counts and the
 * variables as anchors (`#env-var-...`), in the Env Explorer's default order. It is what crawlers,
 * readers without JavaScript, and the first paint see; the island swaps in the full table once
 * `env.json` loads.
 */
export function EnvOutline({ rows }: { rows: EnvRow[] }) {
  const { groupOf, order } = envGrouping(rows, "prefix");
  const byGroup = new Map<string, EnvRow[]>();
  for (const row of rows) byGroup.set(groupOf(row), [...(byGroup.get(groupOf(row)) ?? []), row]);
  return (
    <div className="divide-y">
      {order.map((title) => {
        const members = byGroup.get(title) ?? [];
        const required = members.filter((row) => row.required).length;
        const build = members.filter((row) => row.phase !== "runtime").length;
        const counts = [`${members.length} ${members.length === 1 ? "variable" : "variables"}`, required ? `${required} required` : "", build ? `${build} build-time` : ""].filter(Boolean).join(" · ");
        return (
          <section key={title} className="cv-auto px-4 py-3">
            <h3 className="font-medium font-mono text-[0.8125rem]">
              {title} <span className="ms-1 font-normal font-sans text-muted-foreground text-xs">{counts}</span>
            </h3>
            <p className="env-outline-names">
              {members.map((row) => (
                <span key={row.anchor} id={row.anchor}>
                  {row.name}
                </span>
              ))}
            </p>
          </section>
        );
      })}
    </div>
  );
}
