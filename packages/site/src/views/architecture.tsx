import { REF_ENTITY_KINDS, refEntityKindLabel, type GraphEdge, type RefEntity, type Workspace } from "@groundtruth/ir";
import { TriangleAlertIcon } from "lucide-react";
import { ChipLink, DiffBadge, Facts, KindBadge, SectionHeader, SourceLink, StatGrid, TextLink, type StatItem } from "../components/site.js";
import { AiSummary } from "../components/summary.js";
import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert.js";
import { Badge } from "../components/ui/badge.js";
import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from "../components/ui/card.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import type { ChannelContext } from "../lib/context.js";
import { sourceLink, workspaceDeltas } from "../lib/graph.js";
import { PROTOCOL_LABELS, edgeProtocol, entityProtocol } from "../lib/protocol.js";

function Violations({ ctx }: { ctx: ChannelContext }) {
  const violations = ctx.headDiff?.graph.layerViolations.filter((violation) => violation.status !== "resolved") ?? [];
  if (violations.length === 0) return null;
  const label = (id: string) => ctx.nodes.get(id)?.label ?? id;
  return (
    <Alert variant="error">
      <TriangleAlertIcon />
      <AlertTitle>
        {violations.length} layer violation{violations.length === 1 ? "" : "s"}
      </AlertTitle>
      <AlertDescription>
        <ul className="flex flex-col gap-1">
          {violations.map((violation) => (
            <li key={`${violation.from}-${violation.to}`} className="flex flex-wrap items-center gap-x-1.5">
              <code className="font-mono text-foreground text-xs">{label(violation.from)}</code>
              <span>({violation.fromRole}) imports</span>
              <code className="font-mono text-foreground text-xs">{label(violation.to)}</code>
              <span>({violation.toRole})</span>
              <Badge variant={violation.status === "introduced" ? "error" : "secondary"} size="sm">
                {violation.status}
              </Badge>
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

/** Below the architecture map: layer violations, the workspace table, and collapsed families. */
export function ArchitectureDetails({ ctx }: { ctx: ChannelContext }) {
  const entityCounts = new Map<string, number>();
  for (const entity of ctx.snapshot.entities) if (entity.workspace) entityCounts.set(entity.workspace, (entityCounts.get(entity.workspace) ?? 0) + 1);
  const dependents = new Map<string, number>();
  for (const workspace of ctx.snapshot.workspaces) for (const dep of workspace.dependencies) dependents.set(dep, (dependents.get(dep) ?? 0) + 1);
  const deltas = workspaceDeltas(ctx);
  const added = new Set(ctx.headDiff?.graph.nodesAdded ?? []);
  const families = ctx.snapshot.graph.nodes.filter((node) => node.kind === "family");
  const workspaces = [...ctx.snapshot.workspaces].sort((a, b) => (a.name < b.name ? -1 : 1));

  return (
    <div className="flex flex-col gap-12">
      <Violations ctx={ctx} />
      <section className="flex flex-col gap-4">
        <SectionHeader id="workspaces" title="Workspaces" description={`${workspaces.length} packages, with what they define and how they depend on each other`} />
        <Frame>
          <FramePanel className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="ps-4">Workspace</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Runtimes</TableHead>
                  <TableHead>Group</TableHead>
                  <TableHead className="text-right">Entities</TableHead>
                  <TableHead className="text-right">Deps</TableHead>
                  <TableHead className="text-right">Used by</TableHead>
                  <TableHead className="pe-4">Delta</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {workspaces.map((workspace) => {
                  const delta = deltas.get(workspace.id);
                  return (
                    <TableRow key={workspace.id}>
                      <TableCell className="ps-4">
                        <div className="flex items-center gap-2">
                          {added.has(workspace.id) ? <DiffBadge mark="added" /> : null}
                          <TextLink href={ctx.workspaceHref(workspace.id)} mono className="text-[0.8125rem]">
                            {workspace.name}
                          </TextLink>
                        </div>
                        <div className="mt-1 font-mono text-[11px] text-muted-foreground">{workspace.path}</div>
                        {ctx.summaries?.workspaces[workspace.id] ? (
                          <p className="mt-1.5 line-clamp-2 max-w-md whitespace-normal text-muted-foreground text-xs leading-snug" title={`AI summary · cached: ${ctx.summaries.workspaces[workspace.id]?.text}`}>
                            {ctx.summaries.workspaces[workspace.id]?.text}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{workspace.role}</Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{workspace.runtimes.join(", ") || "—"}</TableCell>
                      <TableCell className="text-muted-foreground">{ctx.nodes.get(workspace.id)?.group ?? ""}</TableCell>
                      <TableCell className="text-right tabular-nums">{entityCounts.get(workspace.id) ?? 0}</TableCell>
                      <TableCell className="text-right text-muted-foreground tabular-nums">{workspace.dependencies.length}</TableCell>
                      <TableCell className="text-right text-muted-foreground tabular-nums">{dependents.get(workspace.id) ?? 0}</TableCell>
                      <TableCell className="pe-4">
                        <span className="flex gap-1">
                          {delta?.breaking ? <Badge variant="error" size="sm">!{delta.breaking}</Badge> : null}
                          {delta?.added ? <Badge variant="success" size="sm">+{delta.added}</Badge> : null}
                          {delta?.modified ? <Badge variant="warning" size="sm">~{delta.modified}</Badge> : null}
                          {delta?.removed ? <Badge variant="secondary" size="sm">−{delta.removed}</Badge> : null}
                        </span>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </FramePanel>
        </Frame>
      </section>
      {families.length > 0 ? (
        <section className="flex flex-col gap-4">
          <SectionHeader id="families" title="Package families" description="Collapsed into one node in the workspace view" />
          <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-2">
            {families.map((family) => {
              const members = ctx.snapshot.graph.nodes.filter((node) => node.parent === family.id && node.kind === "workspace");
              return (
                <Card key={family.id} className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
                  <CardHeader className="p-4 pb-3">
                    <CardTitle className="flex items-center gap-2 font-mono text-sm">
                      {family.label}
                      <Badge variant="secondary">{members.length}</Badge>
                    </CardTitle>
                    <CardDescription className="text-xs">{family.role}</CardDescription>
                  </CardHeader>
                  {ctx.summaries?.workspaces[family.id] ? <AiSummary text={ctx.summaries.workspaces[family.id]?.text} model={ctx.summaryModel} className="mx-4 mb-3 border-dashed shadow-none" /> : null}
                  <CardPanel className="flex flex-wrap content-start gap-1.5 p-4 pt-0">
                    {members.map((member) => (
                      <ChipLink key={member.id} href={ctx.workspaceHref(member.id)}>
                        {member.label}
                      </ChipLink>
                    ))}
                  </CardPanel>
                </Card>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/** Workspace page, above its internal map: facts, counts, and dependency neighbours. */
export function WorkspaceSummary({ ctx, workspace, entities }: { ctx: ChannelContext; workspace: Workspace; entities: RefEntity[] }) {
  const node = ctx.nodes.get(workspace.id);
  const dependents = ctx.snapshot.workspaces.filter((other) => other.dependencies.includes(workspace.id)).sort((a, b) => (a.name < b.name ? -1 : 1));
  const delta = ctx.headDiff?.entities.filter((change) => change.owner === workspace.id) ?? [];
  const stats: StatItem[] = REF_ENTITY_KINDS.map((kind) => [kind, entities.filter((entity) => entity.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => {
      const protocol = entityProtocol(kind);
      return { label: refEntityKindLabel(kind, count), value: count, ...(protocol ? { protocol } : {}) };
    });
  stats.push({ label: "Depends on", value: workspace.dependencies.length }, { label: "Used by", value: dependents.length });
  if (delta.length > 0) stats.push({ label: `Changes since ${ctx.headDiff?.base.channel}`, value: delta.length, tone: "warning" });

  return (
    <div className="flex flex-col gap-6">
      <StatGrid items={stats} columns="sm:grid-cols-3 lg:grid-cols-4" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
          <CardHeader className="p-5 pb-3">
            <CardTitle className="text-sm">Details</CardTitle>
          </CardHeader>
          <CardPanel className="p-5 pt-0">
            <Facts
              items={[
                { label: "Path", value: workspace.path, mono: true },
                { label: "Role", value: workspace.role },
                { label: "Runtimes", value: workspace.runtimes.join(", ") || "not detected" },
                ...(node?.group ? [{ label: "Group", value: node.group }] : []),
                ...(workspace.version ? [{ label: "Version", value: workspace.version, mono: true }] : []),
                { label: "Manifest", value: <SourceLink link={sourceLink(ctx, workspace.manifest)} /> },
                ...(workspace.entrypoints.length > 0 ? [{ label: "Entrypoints", value: <span className="flex flex-col gap-1">{workspace.entrypoints.map((entry) => <SourceLink key={entry.path} link={sourceLink(ctx, entry)} />)}</span> }] : []),
              ]}
            />
          </CardPanel>
        </Card>
        <div className="grid grid-cols-1 gap-4">
          <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
            <CardHeader className="p-5 pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                Depends on <Badge variant="secondary">{workspace.dependencies.length}</Badge>
              </CardTitle>
            </CardHeader>
            <CardPanel className="flex flex-wrap content-start gap-1.5 p-5 pt-0">
              {workspace.dependencies.length === 0 ? (
                <span className="text-muted-foreground text-sm">No workspace dependencies.</span>
              ) : (
                workspace.dependencies.map((dep) => (
                  <ChipLink key={dep} href={ctx.workspaceHref(dep)}>
                    {ctx.workspaces.get(dep)?.name ?? dep}
                  </ChipLink>
                ))
              )}
            </CardPanel>
          </Card>
          <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
            <CardHeader className="p-5 pb-3">
              <CardTitle className="flex items-center gap-2 text-sm">
                Used by <Badge variant="secondary">{dependents.length}</Badge>
              </CardTitle>
            </CardHeader>
            <CardPanel className="flex flex-wrap content-start gap-1.5 p-5 pt-0">
              {dependents.length === 0 ? (
                <span className="text-muted-foreground text-sm">No workspace depends on this one.</span>
              ) : (
                dependents.map((other) => (
                  <ChipLink key={other.id} href={ctx.workspaceHref(other.id)}>
                    {other.name}
                  </ChipLink>
                ))
              )}
            </CardPanel>
          </Card>
        </div>
      </div>
    </div>
  );
}

const SECTION_FOR: Record<string, string> = { "cli-command": "reference/cli", "env-var": "reference/env", rpc: "reference/rpc", "http-route": "reference/http", "ipc-channel": "reference/ipc", "mcp-tool": "reference/mcp", "mcp-resource": "reference/mcp", "mcp-prompt": "reference/mcp", route: "reference/routes", schema: "reference/schemas", event: "reference/events", "external-process": "reference/processes", "config-file": "reference/config" };

/** Workspace page, below its internal map: protocol edges and the entities it defines. */
export function WorkspaceDetails({ ctx, workspace, entities }: { ctx: ChannelContext; workspace: Workspace; entities: RefEntity[] }) {
  const hosts = new Set([workspace.id, ...ctx.snapshot.graph.nodes.filter((candidate) => candidate.workspace === workspace.id).map((candidate) => candidate.id)]);
  const protocolEdges = ctx.snapshot.graph.edges.filter((edge) => edge.kind !== "imports" && (hosts.has(edge.from) || hosts.has(edge.to)));
  const inbound = protocolEdges.filter((edge) => hosts.has(edge.to) && !hosts.has(edge.from));
  const outbound = protocolEdges.filter((edge) => hosts.has(edge.from) && !hosts.has(edge.to));
  const internal = protocolEdges.filter((edge) => !inbound.includes(edge) && !outbound.includes(edge));
  const rows: Array<readonly [string, GraphEdge]> = [...inbound.map((edge) => ["in", edge] as const), ...outbound.map((edge) => ["out", edge] as const), ...internal.map((edge) => ["internal", edge] as const)];
  const label = (id: string) => ctx.nodes.get(id)?.label ?? id;
  const linkOf = (id: string) => {
    const target = ctx.nodes.get(id);
    return target?.kind === "workspace" ? ctx.workspaceHref(id) : target?.workspace ? ctx.workspaceHref(target.workspace) : undefined;
  };
  const byKind = REF_ENTITY_KINDS.map((kind) => [kind, entities.filter((entity) => entity.kind === kind).sort((a, b) => (a.name < b.name ? -1 : 1))] as const).filter(([, list]) => list.length > 0);

  return (
    <div className="flex flex-col gap-12">
      {protocolEdges.length > 0 ? (
        <section className="flex flex-col gap-4">
          <SectionHeader id="protocol-edges" title="Protocol edges" description={`${inbound.length} inbound · ${outbound.length} outbound`} />
          <Frame>
            <FramePanel className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="ps-4">Direction</TableHead>
                    <TableHead>Protocol</TableHead>
                    <TableHead>From</TableHead>
                    <TableHead>To</TableHead>
                    <TableHead>Carries</TableHead>
                    <TableHead className="pe-4">Example</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map(([direction, edge]) => {
                    const protocol = edgeProtocol(edge.kind);
                    const via = edge.via ? ctx.entities.get(edge.via) : undefined;
                    return (
                      <TableRow key={edge.id}>
                        <TableCell className="ps-4">
                          <Badge variant={direction === "in" ? "info" : direction === "out" ? "secondary" : "outline"}>{direction}</Badge>
                        </TableCell>
                        <TableCell>
                          <KindBadge protocol={protocol} label={PROTOCOL_LABELS[protocol]} />
                        </TableCell>
                        <TableCell>
                          <TextLink href={linkOf(edge.from)}>{label(edge.from)}</TextLink>
                        </TableCell>
                        <TableCell>
                          <TextLink href={linkOf(edge.to)}>{label(edge.to)}</TextLink>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{edge.label ?? edge.weight ?? ""}</TableCell>
                        <TableCell className="pe-4">{via ? <TextLink href={ctx.entityHref(via.id)} mono className="text-[0.8125rem]">{via.name}</TextLink> : null}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </FramePanel>
          </Frame>
        </section>
      ) : null}
      {byKind.length > 0 ? (
        <section className="flex flex-col gap-4">
          <SectionHeader id="defined-here" title="Defined here" description={`${entities.length} entities`} />
          <div className="grid grid-cols-1 gap-3">
            {byKind.map(([kind, list]) => (
              <Card key={kind} className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
                <CardHeader className="flex flex-row items-center gap-2 p-4 pb-3">
                  <KindBadge kind={kind} />
                  <CardTitle className="text-sm">{refEntityKindLabel(kind, list.length)}</CardTitle>
                  <Badge variant="secondary">{list.length}</Badge>
                </CardHeader>
                <CardPanel className="flex flex-wrap content-start gap-1.5 p-4 pt-0">
                  {list.slice(0, 80).map((entity) => (
                    <ChipLink key={entity.id} href={ctx.entityHref(entity.id)}>
                      {entity.name}
                    </ChipLink>
                  ))}
                  {list.length > 80 ? (
                    <a className="inline-flex h-6 items-center px-1.5 text-muted-foreground text-xs hover:text-foreground" href={ctx.url(SECTION_FOR[kind] ?? "reference")}>
                      +{list.length - 80} more
                    </a>
                  ) : null}
                </CardPanel>
              </Card>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
