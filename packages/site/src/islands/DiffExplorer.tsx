import { ArrowRightIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { DiffBadge, EvidenceLink, KindBadge, SourceLink, Ticks } from "../components/site.js";
import { Alert, AlertDescription } from "../components/ui/alert.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame } from "../components/ui/frame.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import type { DiffMark } from "../lib/protocol.js";
import type { CompactChange, CompactFieldChange } from "../lib/types.js";
import { FilterSelect, SearchInput } from "./filters.js";

export interface DiffExplorerProps {
  /** Changes rendered before the full list loads (the breaking ones). */
  initial: CompactChange[];
  total: number;
  /** `compare/<pair>/changes.json`. */
  dataUrl: string;
  kinds: Array<{ kind: string; label: string; count: number }>;
  subsystems: Array<{ name: string; count: number }>;
  severityCounts: Record<string, number>;
}

const SEVERITIES = ["breaking", "notable", "patch"] as const;
const RANK: Record<string, number> = { breaking: 0, notable: 1, patch: 2 };
const PAGE = 120;

function fieldMark(field: CompactFieldChange): DiffMark {
  if (field.severity === "breaking") return "breaking";
  if (field.op === "added") return "added";
  if (field.op === "removed") return "removed";
  return "changed";
}

/** Client-side structural diff explorer: severity, kind, subsystem, and text filters over every entity change. */
export default function DiffExplorer({ initial, total, dataUrl, kinds, subsystems, severityCounts }: DiffExplorerProps) {
  const [changes, setChanges] = useState<CompactChange[]>(initial);
  const [loaded, setLoaded] = useState(initial.length >= total);
  const [severity, setSeverity] = useState("all");
  const [kind, setKind] = useState("all");
  const [subsystem, setSubsystem] = useState("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (loaded) return;
    let cancelled = false;
    fetch(dataUrl)
      .then((response) => {
        if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
        return response.json() as Promise<CompactChange[]>;
      })
      .then((list) => {
        if (cancelled) return;
        setChanges(list);
        setLoaded(true);
      })
      .catch((cause: Error) => !cancelled && setError(`Showing breaking changes only: the full list failed to load (${cause.message}).`));
    return () => {
      cancelled = true;
    };
  }, [dataUrl, loaded]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return changes
      .filter(
        (change) =>
          (severity === "all" || change.severity === severity) &&
          (kind === "all" || change.kind === kind) &&
          (subsystem === "all" || change.subsystem === subsystem) &&
          (needle === "" || change.name.toLowerCase().includes(needle) || change.reasons.some((reason) => reason.toLowerCase().includes(needle)) || change.evidence.some((item) => item.subject.toLowerCase().includes(needle) || String(item.pr ?? "") === needle.replace(/^#/, ""))),
      )
      .map((change, index) => ({ change, index }))
      .sort((a, b) => (RANK[a.change.severity] ?? 3) - (RANK[b.change.severity] ?? 3) || a.index - b.index)
      .map((entry) => entry.change);
  }, [changes, severity, kind, subsystem, query]);

  const all = SEVERITIES.reduce((sum, value) => sum + (severityCounts[value] ?? 0), 0);

  return (
    <div className="flex flex-col gap-4">
      <Frame>
        <div className="flex flex-col gap-2 p-1.5 lg:flex-row lg:flex-wrap lg:items-center">
          <SearchInput className="lg:w-56" value={query} onChange={setQuery} placeholder="Filter by name, reason, PR…" label="Filter changes" />
          <ToggleGroup size="sm" variant="outline" value={[severity]} onValueChange={(value) => value.length > 0 && setSeverity(String(value[0]))} aria-label="Severity" className="max-w-full overflow-x-auto [scrollbar-width:none]">
            <ToggleGroupItem value="all" className="gap-1.5 px-2.5 text-xs not-data-pressed:text-muted-foreground">
              All <span className="text-muted-foreground tabular-nums">{all}</span>
            </ToggleGroupItem>
            {SEVERITIES.map((value) => (
              <ToggleGroupItem key={value} value={value} className="gap-1.5 px-2.5 text-xs not-data-pressed:text-muted-foreground capitalize">
                <span aria-hidden="true" className={value === "breaking" ? "size-1.5 rounded-full bg-destructive" : value === "notable" ? "size-1.5 rounded-full bg-warning" : "size-1.5 rounded-full bg-muted-foreground/48"} />
                {value}
                <span className="text-muted-foreground tabular-nums">{severityCounts[value] ?? 0}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <FilterSelect label="Entity kind" value={kind} onChange={setKind} items={[{ value: "all", label: "All kinds" }, ...kinds.map((item) => ({ value: item.kind, label: `${item.label} (${item.count})` }))]} />
          {subsystems.length > 0 ? <FilterSelect label="Subsystem" value={subsystem} onChange={setSubsystem} items={[{ value: "all", label: "All subsystems" }, ...subsystems.map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }))]} /> : null}
          <span className="px-1.5 text-muted-foreground text-xs tabular-nums lg:ms-auto">
            {filtered.length} of {loaded ? changes.length : total}
            {loaded ? "" : " · loading…"}
          </span>
        </div>
      </Frame>
      {error ? (
        <Alert variant="warning">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {filtered.length === 0 ? (
        <Empty className="rounded-xl border border-dashed">
          <EmptyHeader>
            <EmptyTitle>No change matches</EmptyTitle>
            <EmptyDescription>Widen the severity or clear the filters.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {filtered.slice(0, limit).map((change) => (
            <li key={`${change.id}:${change.op}`} className="overflow-hidden rounded-xl border bg-background shadow-xs/5">
              <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                <DiffBadge mark={change.mark} />
                <KindBadge kind={change.kind} />
                {change.href ? (
                  <a className="min-w-0 break-all font-mono font-medium text-[0.8125rem] hover:underline hover:underline-offset-4" href={change.href}>
                    {change.name}
                  </a>
                ) : (
                  <span className="min-w-0 break-all font-mono font-medium text-[0.8125rem]">{change.name}</span>
                )}
                <span className="text-muted-foreground text-xs">{change.op}</span>
                {change.severity === "breaking" && change.mark !== "breaking" ? <Badge variant="error">breaking</Badge> : null}
                {change.subsystem ? <Badge variant="outline">{change.subsystem}</Badge> : null}
                {change.evidence.length > 0 ? (
                  <span className="ms-auto flex flex-wrap gap-1">
                    {change.evidence.map((item) => (
                      <EvidenceLink key={item.sha} href={item.href} sha={item.sha} {...(item.pr !== undefined ? { pr: item.pr } : {})} title={item.subject} />
                    ))}
                  </span>
                ) : null}
              </div>
              {change.reasons.length > 0 ? <p className="-mt-1 px-4 pb-3 text-muted-foreground text-sm"><Ticks text={change.reasons.slice(0, 3).join(" · ")} /></p> : null}
              {change.fields.length > 0 ? (
                <div className="divide-y border-t bg-muted/24">
                  {change.fields.map((field, index) => (
                    <div key={`${field.path}-${index}`} className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 px-4 py-2 sm:grid-cols-[auto_minmax(8rem,14rem)_minmax(0,1fr)]">
                      <DiffBadge mark={fieldMark(field)} className="mt-0.5" />
                      <code className="break-all pt-0.5 font-mono text-xs">{field.path}</code>
                      <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-1.5 text-xs sm:col-span-1">
                        {field.before !== undefined ? <code className="max-w-full break-all rounded-md bg-destructive/8 px-1.5 py-0.5 font-mono text-destructive-foreground line-through decoration-destructive-foreground/40 dark:bg-destructive/16">{field.before}</code> : null}
                        {field.before !== undefined && field.after !== undefined ? <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" /> : null}
                        {field.after !== undefined ? <code className="max-w-full break-all rounded-md bg-success/8 px-1.5 py-0.5 font-mono text-success-foreground dark:bg-success/16">{field.after}</code> : null}
                        {field.reason ? <span className="text-muted-foreground"><Ticks text={field.reason} /></span> : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {change.source ? (
                <div className="border-t px-4 py-2">
                  <SourceLink link={change.source} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {filtered.length > limit ? (
        <Button variant="outline" className="self-center" onClick={() => setLimit((value) => value + PAGE)}>
          Show {Math.min(PAGE, filtered.length - limit)} more of {filtered.length - limit}
        </Button>
      ) : null}
    </div>
  );
}

