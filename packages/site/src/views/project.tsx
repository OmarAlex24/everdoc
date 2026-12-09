import { REF_ENTITY_KINDS, refEntityKindLabel, type ChangelogBucket, type ChangelogFeatureGroup, type ChangelogItem, type Snapshot } from "@everdoc/ir";
import { ArrowUpRightIcon, ChevronRightIcon, TagIcon } from "lucide-react";
import { EvidenceLink, ExternalLink, Meter, ProtocolDot, SectionHeader, SourceLink, StatGrid, TextLink, Ticks } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { Card, CardDescription, CardHeader, CardPanel, CardTitle } from "../components/ui/card.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FramePanel } from "../components/ui/frame.js";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table.js";
import { comparePair, type ChannelContext } from "../lib/context.js";
import { commitUrl, prUrl } from "../lib/diff.js";
import { sourceLink } from "../lib/graph.js";
import { formatDate } from "../lib/page.js";
import { entityProtocol } from "../lib/protocol.js";
import { plural } from "../lib/utils.js";
import { featureCardModel, MaturityPill, ThemedShot, type FeatureCardModel } from "./feature-visuals.js";

type Commit = NonNullable<Snapshot["history"]>["commits"][number];

const TYPE_VARIANT: Record<string, "success" | "info" | "warning" | "secondary"> = { feat: "success", fix: "info", perf: "warning" };

/** One commit as a list row: conventional type, breaking flag, subject, PR evidence, short SHA, and optionally its date. */
export function CommitLine({ repo, commit, date }: { repo: string | undefined; commit: Pick<Commit, "sha" | "subject" | "type" | "breaking" | "pr">; date?: string }) {
  return (
    <li className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
      <Badge variant={commit.type ? (TYPE_VARIANT[commit.type] ?? "secondary") : "outline"} className="w-16 justify-center">
        {commit.type ?? "commit"}
      </Badge>
      {commit.breaking ? <Badge variant="error">breaking</Badge> : null}
      <span className="min-w-0 flex-1 truncate">{commit.subject}</span>
      {commit.pr !== undefined ? <EvidenceLink href={prUrl(repo, commit.pr)} pr={commit.pr} sha={commit.sha} title={commit.subject} /> : null}
      {date ? <span className="text-muted-foreground text-xs tabular-nums">{formatDate(date)}</span> : null}
      <ExternalLink className="font-mono text-muted-foreground text-xs hover:text-foreground" href={commitUrl(repo, commit.sha)}>
        {commit.sha.slice(0, 7)}
      </ExternalLink>
    </li>
  );
}

/** Changelog buckets rendered inline (the newest); `changes.md` has every one. */
export const MAX_CHANGELOG_BUCKETS = 12;
/** Commits shown per changelog section and in the platform list. */
export const MAX_CHANGELOG_ITEMS = 8;
export const MAX_PLATFORM_ITEMS = 30;

/** True when the snapshot's changelog attributes at least one commit to a vertical feature. */
export function hasFeatureChangelog(snapshot: Snapshot): boolean {
  return (snapshot.history?.changelog ?? []).some((bucket) => bucket.groups.length > 0);
}

function ChangelogItems({ repo, items, max }: { repo: string | undefined; items: readonly ChangelogItem[]; max: number }) {
  return (
    <ul className="cl-items">
      {items.slice(0, max).map((item) => (
        <li key={item.sha}>
          <span title={item.subject}>
            <Ticks text={item.subject} />
          </span>
          {item.pr !== undefined ? <EvidenceLink href={prUrl(repo, item.pr)} pr={item.pr} sha={item.sha} title={item.subject} /> : null}
          <ExternalLink className="cl-sha" href={commitUrl(repo, item.sha)}>
            {item.sha.slice(0, 7)}
          </ExternalLink>
        </li>
      ))}
      {items.length > max ? <li className="text-muted-foreground text-xs">+{items.length - max} more</li> : null}
    </ul>
  );
}

function bucketDates(bucket: ChangelogBucket): string {
  if (bucket.kind === "release") return formatDate(bucket.date);
  const from = formatDate(bucket.from ?? bucket.date);
  const to = formatDate(bucket.to ?? bucket.date);
  return from === to ? from : `${from} – ${to}`;
}

const groupCommits = (group: ChangelogFeatureGroup) => group.breaking.length + group.features.length + group.fixes.length + group.other.length;

/** A changelog group's commits by section: breaking, new, fixes, other. */
function GroupSections({ repo, group }: { repo: string | undefined; group: ChangelogFeatureGroup }) {
  const sections: Array<[string, string, readonly ChangelogItem[]]> = [
    ["breaking", "Breaking", group.breaking],
    ["features", "New", group.features],
    ["fixes", "Fixes", group.fixes],
    ["other", "Other", group.other],
  ];
  return (
    <>
      {sections.map(([key, label, items]) =>
        items.length > 0 ? (
          <div key={key} className="cl-sec" data-sec={key}>
            <p>
              {label} · {items.length}
            </p>
            <ChangelogItems repo={repo} items={items} max={MAX_CHANGELOG_ITEMS} />
          </div>
        ) : null,
      )}
    </>
  );
}

/**
 * The feature changelog, product first: release and weekly buckets on a timeline; in each, the
 * product features that changed as release-note cards (screenshot, maturity, what the feature
 * does, then its commits), and internal subsystems with cross-cutting platform work folded into
 * one disclosure (open when the bucket changed no product feature, so nothing looks empty).
 */
export function FeatureChangelog({ ctx }: { ctx: ChannelContext }) {
  const buckets = ctx.snapshot.history?.changelog ?? [];
  const repo = ctx.repoUrl;
  const shown = buckets.slice(0, MAX_CHANGELOG_BUCKETS);
  const features = new Map((ctx.snapshot.features ?? []).map((feature) => [feature.id, feature]));
  const card = new Map<string, FeatureCardModel>();
  const cardOf = (id: string | undefined) => {
    const feature = id ? features.get(id) : undefined;
    if (!feature) return undefined;
    let model = card.get(feature.id);
    if (!model) card.set(feature.id, (model = featureCardModel(ctx, feature)));
    return model;
  };
  return (
    <section className="flex flex-col gap-6">
      <SectionHeader id="changelog" title="What's new" description="Newest first. Each release or week leads with the product features it changed; internal subsystems and cross-cutting work are folded below." />
      <ol className="cl-list">
        {shown.map((bucket) => {
          const tierOf = (group: ChangelogFeatureGroup) => group.tier ?? (group.featureId ? features.get(group.featureId)?.tier : undefined);
          const product = bucket.groups.filter((group) => tierOf(group) !== "internal");
          const internal = bucket.groups.filter((group) => tierOf(group) === "internal");
          const platform = bucket.platform ?? [];
          const folded = internal.reduce((sum, group) => sum + groupCommits(group), 0) + platform.length;
          return (
            <li key={bucket.id} id={bucket.id} className="cl-bucket" data-kind={bucket.kind}>
              <div className="cl-head">
                {bucket.url ? (
                  <a className="cl-label hover:underline hover:underline-offset-4" href={bucket.url} target="_blank" rel="noopener">
                    {bucket.label}
                  </a>
                ) : (
                  <span className="cl-label">{bucket.label}</span>
                )}
                <Badge variant="outline">{bucket.kind === "release" ? "Release" : "Week"}</Badge>
                <span className="cl-date">
                  {bucketDates(bucket)}
                  {bucket.previousTag ? ` · after ${bucket.previousTag}` : ""}
                </span>
                <span className="cl-counts">
                  {bucket.counts.breaking > 0 ? <Badge variant="error">{bucket.counts.breaking} breaking</Badge> : null}
                  <Badge variant={bucket.counts.features > 0 ? "success" : "secondary"} title="Commits of type feat">
                    {bucket.counts.features} new
                  </Badge>
                  <Badge variant={bucket.counts.fixes > 0 ? "info" : "secondary"} title="Commits of type fix">
                    {bucket.counts.fixes} {bucket.counts.fixes === 1 ? "fix" : "fixes"}
                  </Badge>
                  <Badge variant="outline">{plural(bucket.counts.commits, "commit", "commits")}</Badge>
                </span>
              </div>
              {product.map((group) => {
                const href = ctx.featureHref(group.featureId ?? group.slug);
                const model = cardOf(group.featureId);
                const summary = model?.description ?? group.summary;
                return (
                  <article key={group.featureId ?? group.slug} className="cl-group cl-pcard">
                    {model?.visual ? (
                      <a className="cl-thumb" href={href ?? model.visual.walkthroughHref} tabIndex={-1} aria-hidden="true">
                        <ThemedShot visual={model.visual} alt="" />
                      </a>
                    ) : null}
                    <div className="cl-pbody">
                      <div className="cl-group-h">
                        <span className="cl-group-t">
                          {href ? <a href={href}>{group.title}</a> : <span>{group.title}</span>}
                          {model?.maturity ? <MaturityPill maturity={model.maturity} title={`Declared ${model.maturity} in source`} /> : null}
                        </span>
                        {href ? (
                          <a className="cl-how" href={href}>
                            How it works →
                          </a>
                        ) : null}
                      </div>
                      {summary ? (
                        <p className="cl-summary">
                          <Ticks text={summary} />
                        </p>
                      ) : null}
                      <GroupSections repo={repo} group={group} />
                    </div>
                  </article>
                );
              })}
              {folded > 0 ? (
                <details className="cl-internal ft-details" open={product.length === 0}>
                  <summary>Internal &amp; platform changes ({plural(folded, "commit", "commits")})</summary>
                  <div className="cl-internal-body">
                    {internal.map((group) => {
                      const href = ctx.featureHref(group.featureId ?? group.slug);
                      return (
                        <div key={group.featureId ?? group.slug} className="cl-igroup">
                          <p className="cl-igroup-t">
                            {href ? <a href={href}>{group.title}</a> : <span>{group.title}</span>}
                            <span>{plural(groupCommits(group), "commit", "commits")}</span>
                          </p>
                          <GroupSections repo={repo} group={group} />
                        </div>
                      );
                    })}
                    {platform.length > 0 ? (
                      <div className="cl-igroup">
                        <p className="cl-igroup-t">
                          <span>Platform / cross-cutting</span>
                          <span>{plural(platform.length, "commit", "commits")}</span>
                        </p>
                        <ChangelogItems repo={repo} items={platform} max={MAX_PLATFORM_ITEMS} />
                      </div>
                    ) : null}
                  </div>
                </details>
              ) : null}
            </li>
          );
        })}
      </ol>
      {buckets.length > shown.length ? (
        <p className="text-muted-foreground text-sm">
          {buckets.length - shown.length} older {buckets.length - shown.length === 1 ? "bucket is" : "buckets are"} in <TextLink href={ctx.url("changes.md")}>changes.md</TextLink>.
        </p>
      ) : null}
    </section>
  );
}

/** `/changes`: structural diffs, then the feature changelog (or commits by subsystem when no commit maps to a feature), and releases. */
export function ChangesView({ ctx }: { ctx: ChannelContext }) {
  const history = ctx.snapshot.history;
  const repo = ctx.repoUrl;
  const featured = hasFeatureChangelog(ctx.snapshot);
  const diffs = ctx.data.diffs.filter((diff) => diff.base.channel === ctx.channel || diff.head.channel === ctx.channel);
  const bySubsystem = new Map<string, Commit[]>();
  for (const commit of history?.commits ?? []) {
    const key = commit.subsystem ?? commit.scope ?? "other";
    const list = bySubsystem.get(key) ?? [];
    list.push(commit);
    bySubsystem.set(key, list);
  }
  const subsystems = [...bySubsystem].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));

  return (
    <div className="flex flex-col gap-12">
      {diffs.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {diffs.map((diff) => (
            <a key={comparePair(diff)} href={`${ctx.base}compare/${comparePair(diff)}`} className="group flex flex-col gap-2 rounded-xl border bg-background p-4 shadow-xs/5 transition-colors hover:bg-accent/40">
              <span className="flex items-center justify-between gap-2">
                <span className="font-mono font-semibold text-sm">
                  {diff.base.channel} → {diff.head.channel}
                </span>
                <ArrowUpRightIcon aria-hidden="true" className="size-4 text-muted-foreground transition-colors group-hover:text-foreground" />
              </span>
              <span className="text-sm">{diff.headline}</span>
              <span className="flex flex-wrap gap-1.5">
                <Badge variant={diff.summary.severity.breaking > 0 ? "error" : "secondary"}>{diff.summary.severity.breaking} breaking</Badge>
                <Badge variant={diff.summary.severity.notable > 0 ? "warning" : "secondary"}>{diff.summary.severity.notable} notable</Badge>
                <Badge variant="outline">{diff.commits.total.toLocaleString("en-US")} commits</Badge>
              </span>
            </a>
          ))}
        </div>
      ) : null}
      {featured ? <FeatureChangelog ctx={ctx} /> : null}
      {history && history.releases.length > 0 ? (
        <section className="flex flex-col gap-4">
          <SectionHeader id="releases" title="Releases" description="Newest first" />
          <Frame>
            <FramePanel className="p-0">
              <ol className="divide-y">
                {history.releases.map((release) => (
                  <li key={release.tag} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                    <TagIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                    <TextLink href={release.url} mono className="text-[0.8125rem]">
                      {release.tag}
                    </TextLink>
                    {release.prerelease ? <Badge variant="secondary">prerelease</Badge> : null}
                    <span className="text-muted-foreground text-xs">{formatDate(release.date)}</span>
                    <span className="ms-auto flex items-center gap-2 font-mono text-muted-foreground text-xs">
                      <ExternalLink href={commitUrl(repo, release.commit)} className="hover:text-foreground">
                        {release.commit.slice(0, 12)}
                      </ExternalLink>
                      {release.previousTag ? <span>after {release.previousTag}</span> : null}
                    </span>
                  </li>
                ))}
              </ol>
            </FramePanel>
          </Frame>
        </section>
      ) : null}
      {!featured && subsystems.length > 0 ? (
        <section className="flex flex-col gap-4">
          <SectionHeader id="commits" title="Commits by subsystem" description={`${history?.commits.length ?? 0} since the previous release`} />
          <div className="flex flex-col gap-2">
            {subsystems.map(([name, commits]) => (
              <details key={name} className="group rounded-xl border bg-background shadow-xs/5" open={commits.length <= 12}>
                <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon aria-hidden="true" className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
                  <span className="font-mono font-semibold text-[0.8125rem]">{name}</span>
                  <Badge variant="secondary" className="ms-auto">
                    {commits.length} commits
                  </Badge>
                </summary>
                <ul className="flex flex-col divide-y border-t">
                  {commits.slice(0, 60).map((commit) => (
                    <CommitLine key={commit.sha} repo={repo} commit={commit} />
                  ))}
                  {commits.length > 60 ? <li className="px-4 py-2 text-muted-foreground text-xs">+{commits.length - 60} more</li> : null}
                </ul>
              </details>
            ))}
          </div>
        </section>
      ) : null}
      {!history ? (
        <Empty className="rounded-xl border border-dashed">
          <EmptyHeader>
            <EmptyTitle>No history</EmptyTitle>
            <EmptyDescription>No git history was collected for this snapshot.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
    </div>
  );
}

/** `/about/coverage`: extraction coverage, pairing, drift, and diagnostics. */
export function CoverageView({ ctx }: { ctx: ChannelContext }) {
  const { snapshot } = ctx;
  const num = (value: unknown) => (typeof value === "number" ? value : 0);
  const rows = REF_ENTITY_KINDS.map((kind) => {
    const list = snapshot.entities.filter((entity) => entity.kind === kind);
    const paired = list.filter((entity) => entity.attributes && "handlers" in entity.attributes);
    const handled = paired.filter((entity) => num(entity.attributes?.["handlers"]) > 0).length;
    const called = paired.filter((entity) => num(entity.attributes?.["callers"]) > 0).length;
    const both = paired.filter((entity) => num(entity.attributes?.["handlers"]) > 0 && num(entity.attributes?.["callers"]) > 0).length;
    return { kind, total: list.length, paired: paired.length, handled, called, both, documented: list.filter((entity) => entity.description).length };
  }).filter((row) => row.total > 0);
  const pct = (part: number, whole: number) => (whole === 0 ? "—" : `${Math.round((part / whole) * 100)}%`);
  const complete = snapshot.flows.filter((flow) => flow.completeness === "complete").length;
  const status = { fresh: 0, stale: 0, broken: 0 } as Record<string, number>;
  for (const page of snapshot.docs) status[page.status ?? "fresh"] = (status[page.status ?? "fresh"] ?? 0) + 1;
  const diagnostics = new Map<string, { severity: string; count: number; examples: typeof snapshot.diagnostics }>();
  for (const diagnostic of snapshot.diagnostics) {
    const entry = diagnostics.get(diagnostic.code) ?? { severity: diagnostic.severity, count: 0, examples: [] };
    entry.count++;
    if (entry.examples.length < 3) entry.examples.push(diagnostic);
    diagnostics.set(diagnostic.code, entry);
  }
  const sorted = [...diagnostics].sort((a, b) => b[1].count - a[1].count);
  const views = snapshot.graph.views.length;
  const meta = snapshot.meta;

  return (
    <div className="flex flex-col gap-12">
      <StatGrid
        columns="sm:grid-cols-3"
        items={[
          { label: "Entities", value: snapshot.entities.length.toLocaleString("en-US") },
          { label: "Flows resolved end to end", value: pct(complete, snapshot.flows.length) },
          { label: "Docs fresh", value: pct(status["fresh"] ?? 0, snapshot.docs.length) },
          { label: "Graph views", value: views },
          { label: "Diagnostics", value: snapshot.diagnostics.length },
          ...(meta.durationMs !== undefined ? [{ label: "Extraction time", value: `${(meta.durationMs / 1000).toFixed(1)}s` }] : []),
        ]}
      />
      <section className="flex flex-col gap-4">
        <SectionHeader id="pairing" title="Entities and pairing" description="Handler ↔ caller resolution per kind" />
        <Frame>
          <FramePanel className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="ps-4">Kind</TableHead>
                  <TableHead className="text-right">Count</TableHead>
                  <TableHead className="text-right">With handler</TableHead>
                  <TableHead className="text-right">With caller</TableHead>
                  <TableHead className="text-right">Fully paired</TableHead>
                  <TableHead className="pe-4 text-right">Documented</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.kind}>
                    <TableCell className="ps-4">
                      <span className="flex items-center gap-2">
                        <ProtocolDot protocol={entityProtocol(row.kind)} />
                        {refEntityKindLabel(row.kind, 2)}
                      </span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{row.total.toLocaleString("en-US")}</TableCell>
                    <TableCell className="text-right text-muted-foreground tabular-nums">{row.paired ? `${row.handled} · ${pct(row.handled, row.paired)}` : "—"}</TableCell>
                    <TableCell className="text-right text-muted-foreground tabular-nums">{row.paired ? `${row.called} · ${pct(row.called, row.paired)}` : "—"}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.paired ? pct(row.both, row.paired) : "—"}</TableCell>
                    <TableCell className="pe-4 text-right text-muted-foreground tabular-nums">{pct(row.documented, row.total)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </FramePanel>
        </Frame>
      </section>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
          <CardHeader className="p-5 pb-3">
            <CardTitle className="text-sm">Flows</CardTitle>
            <CardDescription className="text-xs">{snapshot.flows.length} traced</CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3 p-5 pt-0">
            <Meter label={`${complete} of ${snapshot.flows.length} complete`} parts={[{ value: complete, className: "bg-success" }, { value: snapshot.flows.length - complete, className: "bg-warning/48" }]} />
            <p className="text-muted-foreground text-sm">
              {complete} resolved end to end, {snapshot.flows.length - complete} partial: at least one hop goes through dynamic dispatch that static analysis cannot follow.
            </p>
          </CardPanel>
        </Card>
        <Card className="rounded-xl before:rounded-[calc(var(--radius-xl)-1px)]">
          <CardHeader className="p-5 pb-3">
            <CardTitle className="text-sm">Documentation drift</CardTitle>
            <CardDescription className="text-xs">{snapshot.docs.length} pages</CardDescription>
          </CardHeader>
          <CardPanel className="flex flex-col gap-3 p-5 pt-0">
            <Meter label="Fresh, stale, and broken docs" parts={[{ value: status["fresh"] ?? 0, className: "bg-success" }, { value: status["stale"] ?? 0, className: "bg-warning" }, { value: status["broken"] ?? 0, className: "bg-destructive" }]} />
            <p className="text-muted-foreground text-sm">
              {status["fresh"]} fresh · {status["stale"]} stale · {status["broken"]} broken. <TextLink href={ctx.url("guides")}>Review guides</TextLink>
            </p>
          </CardPanel>
        </Card>
      </div>
      <section className="flex flex-col gap-4">
        <SectionHeader id="diagnostics" title="Diagnostics" description={`${snapshot.diagnostics.length} raised while building this snapshot`} />
        {sorted.length === 0 ? (
          <Empty className="rounded-xl border border-dashed py-8">
            <EmptyHeader>
              <EmptyTitle>No diagnostics</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <Frame>
            <FramePanel className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="ps-4">Code</TableHead>
                    <TableHead>Severity</TableHead>
                    <TableHead className="text-right">Count</TableHead>
                    <TableHead className="pe-4">Examples</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sorted.map(([code, entry]) => (
                    <TableRow key={code}>
                      <TableCell className="ps-4 align-top font-mono text-xs">{code}</TableCell>
                      <TableCell className="align-top">
                        <Badge variant={entry.severity === "error" ? "error" : entry.severity === "warning" ? "warning" : "secondary"}>{entry.severity}</Badge>
                      </TableCell>
                      <TableCell className="text-right align-top tabular-nums">{entry.count}</TableCell>
                      <TableCell className="whitespace-normal pe-4">
                        <div className="flex flex-col gap-1.5">
                          {entry.examples.map((example, index) => (
                            <div key={`${example.message}-${index}`} className="flex min-w-0 flex-col gap-0.5">
                              <span className="text-muted-foreground text-xs leading-snug">{example.message}</span>
                              {example.source ? <SourceLink link={sourceLink(ctx, example.source)} /> : null}
                            </div>
                          ))}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </FramePanel>
          </Frame>
        )}
      </section>
      <p className="text-muted-foreground text-xs">
        Generated by {meta.generator.name} {meta.generator.version} at {meta.generatedAt}. Snapshot content hash <span className="font-mono">{snapshot.contentHash}</span>.
      </p>
    </div>
  );
}
