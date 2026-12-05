import type { DocPage } from "@groundtruth/ir";
import { ChevronRightIcon, CircleCheckIcon, FileWarningIcon, LinkIcon, TriangleAlertIcon } from "lucide-react";
import { ChipLink, SectionHeader, TextLink, Ticks } from "../components/site.js";
import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert.js";
import { Badge } from "../components/ui/badge.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import type { ChannelContext } from "../lib/context.js";
import { formatDate } from "../lib/page.js";

const STATUS_VARIANT = { fresh: "success", stale: "warning", broken: "error" } as const;

export function StatusBadge({ status }: { status: string }) {
  const variant = STATUS_VARIANT[status as keyof typeof STATUS_VARIANT] ?? "secondary";
  return (
    <Badge variant={variant} className="capitalize">
      {status}
    </Badge>
  );
}

/** `/guides`: documents grouped by directory with their drift status. */
export function GuidesIndex({ ctx, groups }: { ctx: ChannelContext; groups: Array<[string, DocPage[]]> }) {
  if (groups.length === 0) {
    return (
      <Empty className="rounded-xl border border-dashed">
        <EmptyHeader>
          <EmptyTitle>No guides indexed</EmptyTitle>
          <EmptyDescription>
            Configure <code className="font-mono">docs.include</code> to add some.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <div className="flex flex-col gap-8">
      {groups.map(([dir, list]) => (
        <Frame key={dir} id={`dir-${dir.replace(/[^a-z0-9]+/gi, "-")}`} className="scroll-m-20">
          <FrameHeader className="flex-row items-center justify-between gap-3 py-3">
            <FrameTitle className="font-mono">{dir}</FrameTitle>
            <FrameDescription>
              {list.length} document{list.length === 1 ? "" : "s"}
            </FrameDescription>
          </FrameHeader>
          <FramePanel className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="ps-4">Document</TableHead>
                  <TableHead className="w-28">Status</TableHead>
                  <TableHead className="w-24 text-right">Mentions</TableHead>
                  <TableHead className="w-20 text-right">Issues</TableHead>
                  <TableHead className="w-32 pe-4">Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((doc) => (
                  <TableRow key={doc.id}>
                    <TableCell className="ps-4">
                      <TextLink href={ctx.docHref(doc.id)}>{doc.title}</TextLink>
                      <div className="mt-1 font-mono text-[11px] text-muted-foreground">{doc.path}</div>
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={doc.status ?? "fresh"} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{doc.mentions.length}</TableCell>
                    <TableCell className="text-right text-muted-foreground tabular-nums">{doc.drift.length || ""}</TableCell>
                    <TableCell className="pe-4 font-mono text-muted-foreground text-xs">{formatDate(doc.updatedAt)}</TableCell>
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

/** Drift banner of a guide: fresh, stale (with the changed symbols), or broken (with the dead links). */
export function DriftAlert({ ctx, doc }: { ctx: ChannelContext; doc: DocPage }) {
  const status = doc.status ?? "fresh";
  const broken = doc.links.filter((link) => link.broken);
  const resolvedMentions = doc.mentions.filter((mention) => ctx.entities.has(mention.entity));
  const staleDrift = doc.drift.filter((drift) => drift.kind !== "broken-link");
  const changedMentions = resolvedMentions.filter((mention) => ctx.changes.has(mention.entity));
  const uniqueMentions = [...new Map(resolvedMentions.map((mention) => [mention.entity, mention])).values()];
  const title = status === "broken" ? `Broken · ${broken.length} broken link${broken.length === 1 ? "" : "s"}` : status === "stale" ? `Stale · ${staleDrift.length} changed symbol${staleDrift.length === 1 ? "" : "s"}` : "Fresh · in sync with the code";
  const detail = [doc.updatedAt ? `Last edited ${formatDate(doc.updatedAt)}` : undefined, `${resolvedMentions.length} code mention${resolvedMentions.length === 1 ? "" : "s"} resolved`, changedMentions.length > 0 ? `${changedMentions.length} changed since ${ctx.headDiff?.base.channel}` : undefined].filter(Boolean).join(" · ");
  const variant = STATUS_VARIANT[status as keyof typeof STATUS_VARIANT] === "error" ? "error" : status === "stale" ? "warning" : "success";
  return (
    <Alert variant={variant}>
      {status === "broken" ? <LinkIcon /> : status === "stale" ? <FileWarningIcon /> : <CircleCheckIcon />}
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <span>{detail}</span>
        {broken.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {broken.map((link, index) => (
              <li key={`${link.target}-${index}`} className="flex flex-wrap items-baseline gap-x-1.5">
                <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 self-center text-destructive" />
                <code className="font-mono text-foreground text-xs">{link.target}</code>
                {link.text ? <span>“{link.text}”</span> : null}
                {link.line ? <span className="text-xs">· line {link.line}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
        {staleDrift.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {staleDrift.slice(0, 12).map((drift, index) => (
              <li key={`${drift.message}-${index}`} className="flex flex-wrap items-baseline gap-x-1.5">
                <span aria-hidden="true" className="font-mono text-warning-foreground">~</span>
                {drift.entity && ctx.entityHref(drift.entity) ? <TextLink href={ctx.entityHref(drift.entity)}><Ticks text={drift.message} /></TextLink> : <span className="text-foreground"><Ticks text={drift.message} /></span>}
                {drift.line ? <span className="text-xs">· line {drift.line}</span> : null}
              </li>
            ))}
            {staleDrift.length > 12 ? <li className="text-xs">+{staleDrift.length - 12} more</li> : null}
          </ul>
        ) : null}
        {uniqueMentions.length > 0 ? (
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
              <ChevronRightIcon aria-hidden="true" className="size-3.5 transition-transform group-open:rotate-90" />
              Resolved mentions ({uniqueMentions.length})
            </summary>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {uniqueMentions.slice(0, 80).map((mention) => (
                <ChipLink key={mention.entity} href={ctx.entityHref(mention.entity)}>
                  {ctx.entities.get(mention.entity)?.name ?? mention.text}
                </ChipLink>
              ))}
            </div>
          </details>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/** Fallback when the document body is not bundled: link to the source and list its headings. */
export function GuideFallback({ doc, permalink }: { doc: DocPage; permalink: string | undefined }) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-dashed p-6">
      <SectionHeader title="Body not bundled" description="This build does not include the document body. Read it at the source:" />
      {permalink ? <TextLink href={permalink}>{doc.path}</TextLink> : null}
      <ul className="flex flex-col gap-1 text-muted-foreground text-sm">
        {doc.headings.map((heading, index) => (
          <li key={`${heading.slug}-${index}`} style={{ paddingInlineStart: `${(heading.depth - 1) * 14}px` }}>
            {heading.text}
          </li>
        ))}
      </ul>
    </section>
  );
}
