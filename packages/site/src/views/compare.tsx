import type { FeatureDiff, SnapshotDiff } from "@everdoc/ir";
import { ArrowRightIcon, FileTextIcon, FileWarningIcon, GitCommitHorizontalIcon, ShieldAlertIcon, TriangleAlertIcon } from "lucide-react";
import { DiffBadge, EvidenceLink, MoreLink, PageHeader, SectionHeader, StatGrid, TextLink, Ticks, externalRender } from "../components/site.js";
import { Alert, AlertDescription, AlertTitle } from "../components/ui/alert.js";
import { AiSummary } from "../components/summary.js";
import { Badge } from "../components/ui/badge.js";
import { buttonVariants } from "../components/ui/button.js";
import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from "../components/ui/card.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import type { ChannelContext } from "../lib/context.js";
import { commitUrl, prUrl } from "../lib/diff.js";
import { splitFeatureDiffs } from "../lib/features.js";
import { countFindings, diffFindings, groupFindings, isPrimary } from "../lib/findings.js";
import { FeatureStage, featureCardModel, MaturityPill } from "./feature-visuals.js";
import { FeatureStatus } from "./features.js";
import { Src } from "./findings.js";

interface CompareProps {
  diff: SnapshotDiff;
  head: ChannelContext;
  base: ChannelContext;
  md: string;
  pair: string;
}

const nodeLabelOf = (head: ChannelContext, base: ChannelContext) => (id: string) => head.nodes.get(id)?.label ?? base.nodes.get(id)?.label ?? id;

/** Compare header, summary strip, and introduced layer violations. */
export function CompareSummary({ diff, head, base, md, pair }: CompareProps) {
  const repo = head.repoUrl;
  const ops = diff.summary.entities;
  const nodeLabel = nodeLabelOf(head, base);
  const introduced = diff.graph.layerViolations.filter((violation) => violation.status === "introduced");
  const findings = diffFindings(diff);
  const found = countFindings(findings);
  const notes = found.conventionRisks + found.hygiene;
  const topFindings = groupFindings(findings.filter(isPrimary)).slice(0, 3);
  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        crumbs={[{ label: "Compare" }, { label: `${diff.base.channel}...${diff.head.channel}` }]}
        title={
          <span className="inline-flex flex-wrap items-center gap-x-3">
            {base.label}
            <ArrowRightIcon aria-hidden="true" className="size-7 text-muted-foreground/64" />
            {head.label}
          </span>
        }
        lede={diff.headline}
        actions={
          <a className={buttonVariants({ variant: "outline", size: "sm" })} href={`${head.base}${md}`} title="This page as Markdown">
            <FileTextIcon />
            Markdown
          </a>
        }
        meta={
          <>
            <Badge variant="outline" render={externalRender(commitUrl(repo, diff.base.commit))} className="gap-1.5 font-mono">
              <span className="font-sans text-muted-foreground">{diff.base.channel}</span>
              {diff.base.ref ?? diff.base.commit.slice(0, 12)}
            </Badge>
            <ArrowRightIcon aria-hidden="true" className="size-3.5" />
            <Badge variant="outline" render={externalRender(commitUrl(repo, diff.head.commit))} className="gap-1.5 font-mono">
              <span className="font-sans text-muted-foreground">{diff.head.channel}</span>
              {diff.head.ref ?? diff.head.commit.slice(0, 12)}
            </Badge>
            <span className="inline-flex items-center gap-1.5">
              <GitCommitHorizontalIcon aria-hidden="true" className="size-3.5" />
              {diff.commits.total.toLocaleString("en-US")} commits ({diff.commits.source}), {diff.commits.cited} cited as evidence
            </span>
          </>
        }
      />
      <AiSummary text={head.data.summaries?.compare[pair]?.text} model={head.data.summaries ? `${head.data.summaries.provider} ${head.data.summaries.model}` : undefined} size="lg" className="max-w-3xl" />
      <StatGrid
        columns="sm:grid-cols-4"
        items={[
          { label: "Breaking", value: diff.summary.severity.breaking, ...(diff.summary.severity.breaking > 0 ? { tone: "error" as const } : {}) },
          { label: "Notable", value: diff.summary.severity.notable, ...(diff.summary.severity.notable > 0 ? { tone: "warning" as const } : {}) },
          { label: "Patch", value: diff.summary.severity.patch },
          { label: "Added", value: `+${ops.added}`, ...(ops.added > 0 ? { tone: "success" as const } : {}) },
          { label: "Modified · renamed · moved", value: `~${ops.modified + ops.renamed + ops.moved}` },
          { label: "Removed", value: `−${ops.removed}` },
          { label: "Flows new or changed", value: diff.summary.flows.added + diff.summary.flows.modified },
          { label: "Docs went stale", value: diff.summary.docs.becameStale },
        ]}
      />
      {findings.length > 0 ? (
        <Alert variant={found.defects > 0 ? "error" : found.provenRisks > 0 ? "warning" : "default"}>
          <ShieldAlertIcon />
          <AlertTitle>
            {found.total} new finding{found.total === 1 ? "" : "s"} in {head.label}
          </AlertTitle>
          <AlertDescription>
            <p>
              {found.defects} defect{found.defects === 1 ? "" : "s"} · {found.provenRisks} proven risk{found.provenRisks === 1 ? "" : "s"} · {notes} convention and hygiene note{notes === 1 ? "" : "s"}
            </p>
            {topFindings.length > 0 ? (
              <ul className="flex flex-col gap-1">
                {topFindings.map(({ key, lead }) => (
                  <li key={key} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-foreground">
                      <Ticks text={lead.title} />
                    </span>
                    <Src ctx={head} path={lead.location.path} line={lead.location.line} />
                  </li>
                ))}
              </ul>
            ) : null}
            <TextLink href={head.url("findings")} className="self-start">
              Open findings
            </TextLink>
          </AlertDescription>
        </Alert>
      ) : null}
      {introduced.length > 0 ? (
        <Alert variant="error">
          <TriangleAlertIcon />
          <AlertTitle>
            {introduced.length} new layer violation{introduced.length === 1 ? "" : "s"}
          </AlertTitle>
          <AlertDescription>
            <ul className="flex flex-col gap-1">
              {introduced.map((violation) => (
                <li key={`${violation.from}-${violation.to}`} className="flex flex-wrap items-center gap-x-1.5">
                  <code className="font-mono text-foreground text-xs">{nodeLabel(violation.from)}</code>
                  <span>({violation.fromRole}) now imports</span>
                  <code className="font-mono text-foreground text-xs">{nodeLabel(violation.to)}</code>
                  <span>({violation.toRole})</span>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

/**
 * Vertical features added, expanded, modified, and removed between the two channels, product
 * features first as highlight cards (screenshot or schematic, status, maturity, what changed),
 * then internal subsystems as compact rows, then removed features; each linked to its page.
 */
export function CompareFeatures({ diff, head, base }: CompareProps) {
  const { updated, removed } = splitFeatureDiffs(diff);
  if (updated.length + removed.length === 0) return null;
  const repo = head.repoUrl;
  const headFeatures = new Map((head.snapshot.features ?? []).map((feature) => [feature.id, feature]));
  const product = updated.filter((change) => change.tier !== "internal");
  const internal = updated.filter((change) => change.tier === "internal");
  const evidence = (change: FeatureDiff) =>
    change.evidence.slice(0, 3).map((item) => <EvidenceLink key={item.sha} href={item.pr !== undefined ? prUrl(repo, item.pr) : commitUrl(repo, item.sha)} sha={item.sha} {...(item.pr !== undefined ? { pr: item.pr } : {})} title={item.subject} />);
  const rows = (changes: readonly FeatureDiff[], ctx: ChannelContext) =>
    changes.map((change) => {
      const href = ctx.featureHref(change.id) ?? ctx.featureHref(change.slug);
      return (
        <li key={`${change.status}-${change.id}`} className="ft-row">
          <FeatureStatus status={change.status} />
          {href ? (
            <a className="min-w-0 truncate font-medium hover:underline hover:underline-offset-4" href={href}>
              {change.title}
            </a>
          ) : (
            <span className="min-w-0 truncate font-medium">{change.title}</span>
          )}
          <span className="ft-meta">{change.headline}</span>
          <span className="ft-end">
            {evidence(change)}
            {href && change.status !== "removed" ? (
              <a className="cl-how" href={href}>
                How it works →
              </a>
            ) : null}
          </span>
        </li>
      );
    });
  return (
    <section className="flex flex-col gap-4">
      <SectionHeader id="features" title="Features" description={[updated.length > 0 ? `${updated.length} new and updated in ${head.label}` : undefined, removed.length > 0 ? `${removed.length} removed` : undefined].filter(Boolean).join(" · ")} />
      {product.length > 0 ? (
        <ul className="cmp-features" aria-label="New and updated product features">
          {product.map((change) => {
            const feature = headFeatures.get(change.id);
            const href = head.featureHref(change.id) ?? head.featureHref(change.slug);
            const model = feature ? featureCardModel(head, feature) : undefined;
            return (
              <li key={`${change.status}-${change.id}`} className="cmp-feature">
                {model ? <FeatureStage ctx={head} model={model} lite /> : null}
                <div className="cmp-feature-b">
                  <p className="cmp-feature-h">
                    <FeatureStatus status={change.status} />
                    {href ? <a href={href}>{change.title}</a> : <span>{change.title}</span>}
                    {model?.flagged ? <MaturityPill maturity={model.maturity} title={model.maturity ? `Declared ${model.maturity} in source` : "Behind a feature flag"} /> : null}
                  </p>
                  {model ? (
                    <p className="cmp-feature-d">
                      <Ticks text={model.description} />
                    </p>
                  ) : null}
                  <p className="cmp-feature-f">
                    <span>{change.headline}</span>
                    {evidence(change)}
                    {href ? (
                      <a className="cl-how" href={href}>
                        How it works →
                      </a>
                    ) : null}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {internal.length > 0 ? (
        <div className="flex flex-col gap-2">
          {product.length > 0 ? <p className="font-medium text-muted-foreground text-sm">Internal subsystems</p> : null}
          <Frame>
            <FramePanel className="p-0">
              <ul className="ft-rows" aria-label="New and updated internal subsystems">
                {rows(internal, head)}
              </ul>
            </FramePanel>
          </Frame>
        </div>
      ) : null}
      {removed.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p className="font-medium text-muted-foreground text-sm">Removed features</p>
          <Frame>
            <FramePanel className="p-0">
              <ul className="ft-rows" aria-label="Removed features">
                {rows(removed, base)}
              </ul>
            </FramePanel>
          </Frame>
        </div>
      ) : null}
    </section>
  );
}

/** Graph and flow deltas, documentation drift, and release notes by subsystem. */
export function CompareDetails({ diff, head, base }: CompareProps) {
  const nodeLabel = nodeLabelOf(head, base);
  const edgeLabel = (id: string) => {
    const edge = head.edges.get(id) ?? base.edges.get(id);
    return edge ? `${nodeLabel(edge.from)} → ${nodeLabel(edge.to)} (${edge.kind})` : id;
  };
  const flowTitle = (id: string) => head.snapshot.flows.find((flow) => flow.id === id)?.title ?? base.snapshot.flows.find((flow) => flow.id === id)?.title ?? id;
  const docs = diff.docs.becameStale.length + diff.docs.fixed.length + diff.docs.added.length;

  return (
    <div className="flex flex-col gap-12">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
          <CardHeader className="p-5 pb-3">
            <CardTitle className="text-sm">Graph</CardTitle>
            <CardDescription className="text-xs">
              +{diff.graph.nodesAdded.length} / −{diff.graph.nodesRemoved.length} nodes · +{diff.graph.edgesAdded.length} / −{diff.graph.edgesRemoved.length} edges
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-1.5 p-5 pt-0 text-sm">
            {diff.graph.nodesAdded.map((id) => (
              <span key={`na-${id}`} className="flex items-center gap-2">
                <DiffBadge mark="added" />
                <span className="font-mono text-[0.8125rem]">{nodeLabel(id)}</span>
              </span>
            ))}
            {diff.graph.nodesRemoved.map((id) => (
              <span key={`nr-${id}`} className="flex items-center gap-2">
                <DiffBadge mark="removed" />
                <span className="font-mono text-[0.8125rem]">{nodeLabel(id)}</span>
              </span>
            ))}
            {diff.graph.edgesAdded.slice(0, 20).map((id) => (
              <span key={`ea-${id}`} className="flex items-center gap-2 text-muted-foreground">
                <DiffBadge mark="added" />
                <span className="truncate">{edgeLabel(id)}</span>
              </span>
            ))}
            {diff.graph.edgesRemoved.slice(0, 20).map((id) => (
              <span key={`er-${id}`} className="flex items-center gap-2 text-muted-foreground">
                <DiffBadge mark="removed" />
                <span className="truncate">{edgeLabel(id)}</span>
              </span>
            ))}
            {diff.graph.edgesAdded.length + diff.graph.edgesRemoved.length > 40 ? <span className="text-muted-foreground text-xs">… and more in diff.json</span> : null}
            <span className="pt-2">
              <MoreLink href={head.url("architecture")}>Open the map with the delta overlay</MoreLink>
            </span>
          </CardPanel>
        </Card>
        <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
          <CardHeader className="p-5 pb-3">
            <CardTitle className="text-sm">Flows</CardTitle>
            <CardDescription className="text-xs">
              +{diff.flows.added.length} · ~{diff.flows.modified.length} · −{diff.flows.removed.length}
            </CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-1.5 p-5 pt-0 text-sm">
            {diff.flows.added.slice(0, 15).map((id) => (
              <span key={`fa-${id}`} className="flex min-w-0 items-center gap-2">
                <DiffBadge mark="added" />
                <TextLink href={head.flowHref(id)} className="truncate">
                  {flowTitle(id)}
                </TextLink>
              </span>
            ))}
            {diff.flows.modified.slice(0, 15).map((id) => (
              <span key={`fm-${id}`} className="flex min-w-0 items-center gap-2">
                <DiffBadge mark="changed" />
                <TextLink href={head.flowHref(id)} className="truncate">
                  {flowTitle(id)}
                </TextLink>
              </span>
            ))}
            {diff.flows.removed.slice(0, 15).map((id) => (
              <span key={`fr-${id}`} className="flex min-w-0 items-center gap-2 text-muted-foreground">
                <DiffBadge mark="removed" />
                <span className="truncate">{flowTitle(id)}</span>
              </span>
            ))}
            {diff.flows.added.length + diff.flows.modified.length + diff.flows.removed.length === 0 ? <span className="text-muted-foreground">No flow changed.</span> : null}
          </CardPanel>
        </Card>
      </div>

      {docs > 0 ? (
        <section className="flex flex-col gap-4">
          <SectionHeader id="docs" title="Documentation drift" description={`${diff.docs.becameStale.length} went stale · ${diff.docs.fixed.length} fixed · ${diff.docs.added.length} added`} />
          <Frame>
            <FramePanel className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="ps-4">Document</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="pe-4">Why</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {diff.docs.becameStale.map((change) => (
                    <TableRow key={`s-${change.id}`}>
                      <TableCell className="ps-4">
                        <TextLink href={head.docHref(change.id)}>{change.title}</TextLink>
                        <div className="mt-1 font-mono text-[11px] text-muted-foreground">{change.path}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="warning" className="gap-1">
                          <FileWarningIcon />
                          {change.before} → {change.after}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-normal pe-4 text-muted-foreground">
                        {change.drift?.[0]?.message ?? ""}
                        {(change.drift?.length ?? 0) > 1 ? <span className="text-muted-foreground/72"> (+{(change.drift?.length ?? 1) - 1} more)</span> : null}
                      </TableCell>
                    </TableRow>
                  ))}
                  {diff.docs.fixed.map((change) => (
                    <TableRow key={`f-${change.id}`}>
                      <TableCell className="ps-4">
                        <TextLink href={head.docHref(change.id)}>{change.title}</TextLink>
                        <div className="mt-1 font-mono text-[11px] text-muted-foreground">{change.path}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="success">
                          {change.before} → {change.after}
                        </Badge>
                      </TableCell>
                      <TableCell className="pe-4 text-muted-foreground">fixed</TableCell>
                    </TableRow>
                  ))}
                  {diff.docs.added.map((id) => (
                    <TableRow key={`a-${id}`}>
                      <TableCell className="ps-4">
                        <TextLink href={head.docHref(id)}>{head.docs.get(id)?.title ?? id}</TextLink>
                      </TableCell>
                      <TableCell>
                        <DiffBadge mark="added" label="new" />
                      </TableCell>
                      <TableCell className="pe-4" />
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </FramePanel>
          </Frame>
        </section>
      ) : null}
    </div>
  );
}
