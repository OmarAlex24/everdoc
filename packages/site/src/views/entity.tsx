import { formatTypeShape, type RefEntity, type TypeShape } from "@everdoc/ir";
import { slug } from "@everdoc/llms";
import { ArrowRightIcon, ChevronRightIcon, LinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ChipLink, DiffBadge, EvidenceLink, Facts, KindBadge, SectionHeader, SourceLink, TextLink, Ticks } from "../components/site.js";
import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert.js";
import { Badge } from "../components/ui/badge.js";
import { Card, CardPanel } from "../components/ui/card.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import TypeShapeTree from "../islands/TypeShapeTree.js";
import type { ChannelContext } from "../lib/context.js";
import { changeMark, commitUrl, prUrl } from "../lib/diff.js";
import type { EntityGroup } from "../lib/grouping.js";
import { entitySignature } from "../lib/flows.js";
import { entityProtocol } from "../lib/protocol.js";
import { shapeRefs } from "../lib/shape.js";
import type { LinkRef } from "../lib/types.js";
import { cn } from "../lib/utils.js";
import { entityWiring } from "../lib/wiring.js";

function shapesOf(entity: RefEntity): Array<{ label: string; shape: TypeShape }> {
  const shapes: Array<{ label: string; shape: TypeShape }> = [];
  const push = (label: string, shape: TypeShape | undefined) => shape && shapes.push({ label, shape });
  switch (entity.kind) {
    case "rpc":
      push("Input", entity.input);
      push(entity.stream ? "Stream output" : "Output", entity.output);
      push("Errors", entity.error);
      break;
    case "mcp-tool":
      push("Parameters", entity.input);
      push("Result", entity.output);
      break;
    case "http-route":
      push("Query", entity.query);
      push("Body", entity.body);
      push("Response", entity.response);
      break;
    case "ipc-channel":
      push("Payload", entity.payload);
      push("Response", entity.response);
      break;
    case "event":
      push("Payload", entity.payload);
      break;
    case "schema":
    case "config-file":
      push("Shape", entity.shape);
      break;
    case "env-var":
      push("Type", entity.type);
      break;
    default:
      break;
  }
  return shapes;
}

function factsOf(entity: RefEntity): Array<{ label: string; value: string; mono?: boolean }> {
  const facts: Array<{ label: string; value: string; mono?: boolean }> = [];
  if (entity.kind === "rpc") {
    if (entity.method !== entity.name) facts.push({ label: "Method", value: entity.method, mono: true });
    if (entity.transport) facts.push({ label: "Transport", value: entity.transport });
  }
  if (entity.kind === "ipc-channel") facts.push({ label: "Direction", value: entity.direction });
  if (entity.kind === "mcp-resource") facts.push({ label: "URI", value: entity.uri, mono: true });
  if (entity.kind === "route") {
    facts.push({ label: "Path", value: entity.path, mono: true });
    if (entity.framework) facts.push({ label: "Router", value: entity.framework });
  }
  if (entity.kind === "external-process") facts.push({ label: "Command", value: [entity.command, ...(entity.args ?? [])].join(" "), mono: true });
  if (entity.kind === "event" && entity.channel) facts.push({ label: "Channel", value: entity.channel, mono: true });
  const framework = entity.attributes?.["framework"];
  if (typeof framework === "string" && entity.kind !== "route") facts.push({ label: "Framework", value: framework });
  return facts;
}

function LinkList({ links, empty }: { links: LinkRef[]; empty: string }) {
  if (links.length === 0) return <span className="text-muted-foreground text-xs">{empty}</span>;
  return (
    <span className="flex flex-col gap-1">
      {links.map((link) => (
        <span key={link.label} className="min-w-0 truncate font-mono text-xs">
          {link.href ? (
            <a href={link.href} className="hover:underline hover:underline-offset-4">
              {link.label}
            </a>
          ) : (
            link.label
          )}
        </span>
      ))}
    </span>
  );
}

function WiringStep({ index, title, count, children }: { index: number; title: string; count?: number; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="flex items-center gap-2 font-medium text-muted-foreground text-xs">
        <span className="flex size-4.5 items-center justify-center rounded-full border bg-background font-mono text-[10px] text-foreground">{index}</span>
        {title}
        {count !== undefined ? <span className="text-muted-foreground/72 tabular-nums">{count}</span> : null}
      </span>
      <div className="min-w-0 ps-6.5">{children}</div>
    </div>
  );
}

/** One reference entry: kind, name, shapes, wiring, diff, and usages. */
export function EntityCard({ ctx, entity, resolveRefs = true, className }: { ctx: ChannelContext; entity: RefEntity; resolveRefs?: boolean; className?: string }) {
  const anchor = ctx.plan.entities.get(entity.id)?.anchor ?? entity.id;
  const protocol = entityProtocol(entity.kind);
  const change = ctx.changes.get(entity.id);
  const mark = change ? changeMark(change) : undefined;
  const repo = ctx.repoUrl;
  const shapes = shapesOf(entity);
  const refs = shapeRefs(ctx, shapes.map((item) => item.shape), resolveRefs ? 1 : 0, resolveRefs ? 24 : 0);
  const wire = protocol && entity.kind !== "route" ? entityWiring(ctx, entity) : undefined;
  const facts = factsOf(entity);
  const permalink = ctx.permalink(entity.source);
  const source: LinkRef = { label: `${entity.source.path}${entity.source.line !== undefined ? `:${entity.source.line}` : ""}`, ...(permalink ? { href: permalink } : {}) };
  const base = ctx.headDiff?.base.channel;

  return (
    <Card id={anchor} className={cn("scroll-m-20 rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]", className)}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <KindBadge kind={entity.kind} />
          {entity.kind === "http-route" ? (
            <Badge variant="outline" className="font-mono">
              {entity.method}
            </Badge>
          ) : null}
          <h3 className="min-w-0 break-all font-mono font-semibold text-sm">
            <a href={`#${anchor}`} className="group inline-flex items-center gap-1.5 hover:underline hover:underline-offset-4">
              {entity.kind === "http-route" ? entity.path : entity.name}
              <LinkIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
            </a>
          </h3>
          {mark ? <DiffBadge mark={mark} title={`${mark} since ${base ?? "base"}${change?.reasons[0] ? `: ${change.reasons[0]}` : ""}`} /> : null}
          {entity.kind === "rpc" && entity.stream ? <Badge variant="info">stream</Badge> : null}
          {entity.deprecated ? <Badge variant="warning">deprecated</Badge> : null}
        </div>
        <div className="flex min-w-0 items-center gap-3">
          {ctx.workspaceHref(entity.workspace) ? (
            <a href={ctx.workspaceHref(entity.workspace)} className="shrink-0 text-muted-foreground text-xs transition-colors hover:text-foreground">
              {ctx.shortName(entity.workspace)}
            </a>
          ) : null}
          <SourceLink link={source} className="max-w-[22rem]" />
        </div>
      </div>
      <CardPanel className="flex flex-col gap-4 px-4 py-4 empty:hidden sm:px-5">
        {entity.description ? <p className="text-foreground/80 text-sm leading-relaxed">{entity.description}</p> : null}
        <Facts items={facts} />
        {entity.kind === "cli-command" ? (
          <div className="flex flex-col gap-3">
            <code className="block overflow-x-auto rounded-lg border bg-muted/48 px-3 py-2 font-mono text-[0.8125rem]">
              <span className="ts-key">{entity.command.join(" ")}</span>
              {entity.args.map((arg) => (
                <span key={arg.name} className="ts-punct">
                  {" "}
                  &lt;{arg.name}
                  {arg.optional ? "?" : ""}&gt;
                </span>
              ))}
              {entity.flags.length > 0 ? <span className="ts-punct"> [flags]</span> : null}
            </code>
            {entity.args.length > 0 ? (
              <div className="overflow-hidden rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Argument</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Description</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {entity.args.map((arg) => (
                      <TableRow key={arg.name}>
                        <TableCell className="font-mono text-xs">
                          {arg.name}
                          {arg.optional ? "?" : ""}
                        </TableCell>
                        <TableCell className="font-mono text-muted-foreground text-xs">{formatTypeShape(arg.type)}</TableCell>
                        <TableCell className="whitespace-normal text-muted-foreground">{arg.description ?? ""}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : null}
            {entity.flags.length > 0 ? (
              <div className="overflow-hidden rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Flag</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Required</TableHead>
                      <TableHead>Default</TableHead>
                      <TableHead>Description</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {entity.flags.map((flag) => (
                      <TableRow key={flag.name}>
                        <TableCell className="font-mono text-xs">
                          --{flag.name}
                          {flag.short ? <span className="text-muted-foreground">, -{flag.short}</span> : null}
                          {flag.repeatable ? <span className="text-muted-foreground"> …</span> : null}
                        </TableCell>
                        <TableCell className="font-mono text-muted-foreground text-xs">{formatTypeShape(flag.type)}</TableCell>
                        <TableCell>{flag.required ? <Badge variant="error">required</Badge> : <span className="text-muted-foreground">—</span>}</TableCell>
                        <TableCell>{flag.default !== undefined ? <code className="font-mono text-xs">{flag.default}</code> : <span className="text-muted-foreground">—</span>}</TableCell>
                        <TableCell className="min-w-48 whitespace-normal text-muted-foreground">
                          {flag.description ?? ""}
                          {flag.deprecated ? " (deprecated)" : ""}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : null}
          </div>
        ) : null}
        {entity.kind === "mcp-prompt" && entity.args.length > 0 ? (
          <Facts items={entity.args.map((arg) => ({ label: `${arg.name}${arg.optional ? "?" : ""}`, value: arg.description ?? formatTypeShape(arg.type) }))} />
        ) : null}
        {shapes.length > 0 ? (
          <div className={shapes.length > 1 ? "grid grid-cols-1 gap-3 lg:grid-cols-2" : "grid grid-cols-1"}>
            {shapes.map((item) => (
              <section key={item.label} className="min-w-0 overflow-hidden rounded-lg border bg-background">
                <header className="border-b bg-muted/48 px-3 py-1.5 font-medium text-muted-foreground text-xs">{item.label}</header>
                <div className="overflow-x-auto px-3 py-2">
                  <TypeShapeTree shape={item.shape} links={refs.links} defs={refs.defs} />
                </div>
              </section>
            ))}
          </div>
        ) : null}
        {wire ? (
          <div aria-label="Wiring" className="grid grid-cols-1 items-start gap-3 rounded-lg border bg-muted/32 p-3 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
            <WiringStep index={1} title="Defined">
              <SourceLink link={wire.defined} icon={false} className="text-foreground" />
              {wire.definedIn ? (
                <span className="mt-1 block text-muted-foreground text-xs">
                  in <TextLink href={wire.definedIn.href}>{wire.definedIn.label}</TextLink>
                </span>
              ) : null}
            </WiringStep>
            <ArrowRightIcon aria-hidden="true" className="mt-0.5 hidden size-3.5 text-muted-foreground/64 sm:block" />
            <WiringStep index={2} title="Handled" {...(wire.handlers !== undefined ? { count: wire.handlers } : {})}>
              <LinkList links={wire.handledBy} empty={wire.handlers ? `${wire.handlers} handler site${wire.handlers === 1 ? "" : "s"}` : "No handler found"} />
            </WiringStep>
            <ArrowRightIcon aria-hidden="true" className="mt-0.5 hidden size-3.5 text-muted-foreground/64 sm:block" />
            <WiringStep index={3} title="Called by" {...(wire.callers !== undefined ? { count: wire.callers } : {})}>
              <LinkList links={wire.calledBy} empty={wire.callers ? `${wire.callers} call site${wire.callers === 1 ? "" : "s"}` : "No static caller"} />
            </WiringStep>
          </div>
        ) : null}
        {change && change.op !== "added" && (change.fieldChanges.length > 0 || change.reasons.length > 0) ? (
          <Alert variant={mark === "breaking" ? "error" : mark === "removed" ? "default" : "warning"}>
            <AlertTitle className="flex flex-wrap items-center gap-2">
              <span>
                Since {base}: <Ticks text={change.reasons.slice(0, 2).join(" · ")} />
              </span>
              {change.evidence.slice(0, 3).map((item) => (
                <EvidenceLink key={item.sha} href={item.pr !== undefined ? prUrl(repo, item.pr) : commitUrl(repo, item.sha)} sha={item.sha} {...(item.pr !== undefined ? { pr: item.pr } : {})} title={item.subject} />
              ))}
            </AlertTitle>
            {change.fieldChanges.length > 0 ? (
              <AlertDescription>
                <ul className="flex flex-col gap-1">
                  {change.fieldChanges.slice(0, 8).map((field) => (
                    <li key={`${field.path}-${field.op}`} className="flex flex-wrap items-baseline gap-x-2">
                      <code className="font-mono text-foreground text-xs">{field.path}</code>
                      <span className="text-xs"><Ticks text={field.reason ?? field.op} /></span>
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            ) : null}
          </Alert>
        ) : null}
        {change && change.op === "added" ? (
          <Alert variant="success">
            <AlertTitle className="flex flex-wrap items-center gap-2">
              <span>New since {base}</span>
              {change.evidence.slice(0, 3).map((item) => (
                <EvidenceLink key={item.sha} href={item.pr !== undefined ? prUrl(repo, item.pr) : commitUrl(repo, item.sha)} sha={item.sha} {...(item.pr !== undefined ? { pr: item.pr } : {})} title={item.subject} />
              ))}
            </AlertTitle>
          </Alert>
        ) : null}
        {wire && (wire.usageTotal > 0 || wire.flows.length > 0) ? (
          <details className="group rounded-lg border">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 font-medium text-muted-foreground text-xs transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon aria-hidden="true" className="size-3.5 transition-transform group-open:rotate-90" />
              {wire.usageTotal} usage{wire.usageTotal === 1 ? "" : "s"}
              {wire.flows.length > 0 ? ` · in ${wire.flows.length} flow${wire.flows.length === 1 ? "" : "s"}` : ""}
            </summary>
            <div className="flex flex-col gap-1.5 border-t px-3 py-2.5">
              {wire.usages.map((usage, index) => (
                <SourceLink key={`${usage.label}-${index}`} link={usage} />
              ))}
              {wire.usageTotal > wire.usages.length ? <span className="text-muted-foreground text-xs">+{wire.usageTotal - wire.usages.length} more</span> : null}
              {wire.flows.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {wire.flows.map((flow) => (
                    <ChipLink key={flow.label} href={flow.href} mono={false}>
                      {flow.label}
                    </ChipLink>
                  ))}
                </div>
              ) : null}
            </div>
          </details>
        ) : null}
      </CardPanel>
    </Card>
  );
}

/** Grouped reference entries with group headings. */
/** Compact, one-line-per-entity table (collapsible groups): name, signature, definition, usages. */
function EntityRows({ ctx, entities }: { ctx: ChannelContext; entities: RefEntity[] }) {
  const base = ctx.headDiff?.base.channel;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="ps-4">Name</TableHead>
          <TableHead>Signature</TableHead>
          <TableHead>Defined at</TableHead>
          <TableHead className="pe-4 text-right">Usages</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {entities.map((entity) => {
          const anchor = ctx.plan.entities.get(entity.id)?.anchor ?? entity.id;
          const change = ctx.changes.get(entity.id);
          const mark = change ? changeMark(change) : undefined;
          const permalink = ctx.permalink(entity.source);
          const signature = entitySignature(entity);
          return (
            <TableRow key={entity.id} id={anchor} className="scroll-m-24 align-top">
              <TableCell className="ps-4 align-top">
                <span className="flex items-center gap-1.5">
                  {mark ? <DiffBadge mark={mark} title={`${mark} since ${base ?? "base"}${change?.reasons[0] ? `: ${change.reasons[0]}` : ""}`} /> : null}
                  <a href={`#${anchor}`} className="font-medium font-mono text-[0.8125rem] hover:underline hover:underline-offset-4">
                    {entity.name}
                  </a>
                </span>
              </TableCell>
              <TableCell className="max-w-[28rem] whitespace-normal align-top">{signature && signature !== entity.name ? <code className="line-clamp-2 break-all font-mono text-muted-foreground text-xs" title={signature}>{signature}</code> : <span className="text-muted-foreground">—</span>}</TableCell>
              <TableCell className="align-top">
                <SourceLink link={{ label: `${entity.source.path.split("/").slice(-2).join("/")}${entity.source.line !== undefined ? `:${entity.source.line}` : ""}`, ...(permalink ? { href: permalink } : {}) }} className="max-w-64" />
              </TableCell>
              <TableCell className="pe-4 text-right align-top text-muted-foreground text-xs tabular-nums">{1 + (entity.usages?.length ?? 0)}</TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/**
 * Grouped entity cards. `collapsible` folds each group into a `<details>` section (first one open)
 * with its count and compact one-line rows, so long lists read as an outline; fragment links still
 * open the right section.
 */
export function EntityList({ ctx, groups, resolveRefs = true, collapsible = false }: { ctx: ChannelContext; groups: EntityGroup[]; resolveRefs?: boolean; collapsible?: boolean }) {
  if (groups.every((group) => group.entities.length === 0)) {
    return (
      <Empty className="rounded-xl border border-dashed">
        <EmptyHeader>
          <EmptyTitle>Nothing here</EmptyTitle>
          <EmptyDescription>Nothing of this kind was found in this snapshot.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  if (collapsible && groups.length > 1) {
    return (
      <div className="flex flex-col gap-3">
        {groups.map((group, index) => (
          <details key={group.title} id={`group-${slug(group.title)}`} className="group/section cv-auto scroll-m-20 rounded-2xl border bg-card not-dark:bg-clip-padding shadow-xs/5" open={index === 0}>
            <summary className="flex cursor-pointer list-none items-center gap-2.5 rounded-2xl px-4 py-3 transition-colors hover:bg-accent/48 group-open/section:rounded-b-none [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open/section:rotate-90" />
              <span className="font-medium font-mono text-sm">{group.title}</span>
              <Badge variant="secondary" className="tabular-nums">
                {group.entities.length}
              </Badge>
              <span className="min-w-0 truncate text-muted-foreground text-xs">{group.note ?? group.entities.slice(0, 6).map((entity) => entity.name).join(", ") + (group.entities.length > 6 ? ", …" : "")}</span>
            </summary>
            <div className="border-t">
              <EntityRows ctx={ctx} entities={group.entities} />
            </div>
          </details>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-10">
      {groups.map((group) => (
        <section key={group.title} className="flex flex-col gap-3">
          {groups.length > 1 || group.note ? <SectionHeader id={`group-${slug(group.title)}`} title={<span className="font-mono text-lg">{group.title}</span>} description={group.note ?? `${group.entities.length} entries`} /> : null}
          <div className="flex flex-col gap-3">
            {group.entities.map((entity) => (
              <EntityCard key={entity.id} ctx={ctx} entity={entity} resolveRefs={resolveRefs} className="cv-auto" />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** "On this page" entries for grouped entity pages: groups when several, otherwise entities. */
export function entityToc(ctx: ChannelContext, groups: EntityGroup[], limit = 60): Array<{ href: string; label: string; depth?: number }> {
  if (groups.length > 1) return groups.slice(0, limit).map((group) => ({ href: `#group-${slug(group.title)}`, label: group.title }));
  return (groups[0]?.entities ?? []).slice(0, limit).map((entity) => ({ href: `#${ctx.plan.entities.get(entity.id)?.anchor ?? entity.id}`, label: entity.kind === "http-route" ? `${entity.method} ${entity.path}` : entity.name }));
}
