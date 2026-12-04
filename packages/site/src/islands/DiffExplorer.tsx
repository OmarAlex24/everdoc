import { useEffect, useMemo, useState } from "react";
import { DIFF_GLYPHS, KIND_BADGES, entityProtocol } from "../lib/protocol.js";
import type { CompactChange } from "../lib/types.js";
import { ExternalIcon } from "./icons.js";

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
const PAGE = 120;

/** Client-side structural diff explorer: severity, kind, subsystem, and text filters over every entity change. */
export default function DiffExplorer({ initial, total, dataUrl, kinds, subsystems, severityCounts }: DiffExplorerProps) {
  const [changes, setChanges] = useState<CompactChange[]>(initial);
  const [loaded, setLoaded] = useState(initial.length >= total);
  const [severity, setSeverity] = useState<Set<string>>(() => new Set(["breaking", "notable"]));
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
    return changes.filter(
      (change) =>
        severity.has(change.severity) &&
        (kind === "all" || change.kind === kind) &&
        (subsystem === "all" || change.subsystem === subsystem) &&
        (needle === "" || change.name.toLowerCase().includes(needle) || change.reasons.some((reason) => reason.toLowerCase().includes(needle)) || change.evidence.some((item) => item.subject.toLowerCase().includes(needle) || String(item.pr ?? "") === needle.replace(/^#/, ""))),
    );
  }, [changes, severity, kind, subsystem, query]);

  const toggleSeverity = (value: string) =>
    setSeverity((current) => {
      const next = new Set(current);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    });

  return (
    <div className="gt-diff">
      <div className="gt-filterbar">
        <div className="gt-sev" role="group" aria-label="Severity">
          {SEVERITIES.map((value) => (
            <button key={value} type="button" className={`chip gt-sev-${value}`} aria-pressed={severity.has(value)} onClick={() => toggleSeverity(value)}>
              <span className={`dmark ${value === "breaking" ? "dmark-breaking" : value === "notable" ? "dmark-changed" : "dmark-removed"}`} aria-hidden="true">
                {value === "breaking" ? "!" : value === "notable" ? "~" : "·"}
              </span>
              {value}
              <span className="faint">{severityCounts[value] ?? 0}</span>
            </button>
          ))}
        </div>
        <select className="gt-select" value={kind} onChange={(event) => setKind(event.target.value)} aria-label="Entity kind">
          <option value="all">All kinds</option>
          {kinds.map((item) => (
            <option key={item.kind} value={item.kind}>
              {item.label} ({item.count})
            </option>
          ))}
        </select>
        <select className="gt-select" value={subsystem} onChange={(event) => setSubsystem(event.target.value)} aria-label="Subsystem">
          <option value="all">All subsystems</option>
          {subsystems.map((item) => (
            <option key={item.name} value={item.name}>
              {item.name} ({item.count})
            </option>
          ))}
        </select>
        <input className="gt-input" type="search" placeholder="Filter by name, reason, PR…" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Filter changes" />
        <span className="faint">
          {filtered.length} of {loaded ? changes.length : total}
          {loaded ? "" : " · loading…"}
        </span>
      </div>
      {error ? <p className="muted">{error}</p> : null}
      <ul className="gt-change-list">
        {filtered.slice(0, limit).map((change) => {
          const protocol = entityProtocol(change.kind);
          return (
            <li key={`${change.id}:${change.op}`} className={`gt-change gt-change-${change.mark}`}>
              <div className="gt-change-head">
                <span className={`dmark dmark-${change.mark}`} title={change.mark}>
                  {DIFF_GLYPHS[change.mark]}
                </span>
                <span className="badge" style={protocol ? { ["--c" as string]: `var(--p-${protocol})` } : undefined}>
                  {KIND_BADGES[change.kind as keyof typeof KIND_BADGES] ?? change.kind}
                </span>
                {change.href ? (
                  <a className="mono gt-change-name link" href={change.href}>
                    {change.name}
                  </a>
                ) : (
                  <span className="mono gt-change-name">{change.name}</span>
                )}
                <span className="faint">{change.op}</span>
                {change.severity === "breaking" && change.mark !== "breaking" ? <span className="badge" style={{ ["--c" as string]: "var(--d-breaking)" }}>breaking</span> : null}
                {change.subsystem ? <span className="badge badge-neutral">{change.subsystem}</span> : null}
                <span className="gt-change-evidence">
                  {change.evidence.map((item) => (
                    <a key={item.sha} href={item.href} target="_blank" rel="noopener" title={item.subject} className="gt-pr">
                      {item.pr !== undefined ? `#${item.pr}` : item.sha.slice(0, 7)}
                    </a>
                  ))}
                </span>
              </div>
              {change.reasons.length > 0 ? <p className="gt-change-reasons">{change.reasons.slice(0, 3).join(" · ")}</p> : null}
              {change.fields.length > 0 ? (
                <table className="gt-fields">
                  <tbody>
                    {change.fields.map((field, index) => (
                      <tr key={`${field.path}-${index}`}>
                        <td className="gt-field-op">
                          <span className={`dmark dmark-${field.severity === "breaking" ? "breaking" : field.op === "added" ? "added" : field.op === "removed" ? "removed" : "changed"}`}>{field.severity === "breaking" ? "!" : field.op === "added" ? "+" : field.op === "removed" ? "−" : "~"}</span>
                        </td>
                        <td className="mono gt-field-path">{field.path}</td>
                        <td className="gt-field-delta">
                          {field.before !== undefined ? <code className="gt-before">{field.before}</code> : null}
                          {field.before !== undefined && field.after !== undefined ? <span className="faint"> → </span> : null}
                          {field.after !== undefined ? <code className="gt-after">{field.after}</code> : null}
                          {field.reason ? <span className="faint gt-field-reason">{field.reason}</span> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
              {change.source ? (
                <div className="gt-change-src">
                  {change.source.href ? (
                    <a className="src" href={change.source.href} target="_blank" rel="noopener">
                      {change.source.label}
                      <ExternalIcon />
                    </a>
                  ) : (
                    <span className="src">{change.source.label}</span>
                  )}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {filtered.length > limit ? (
        <button type="button" className="btn gt-more" onClick={() => setLimit((value) => value + PAGE)}>
          Show {Math.min(PAGE, filtered.length - limit)} more of {filtered.length - limit}
        </button>
      ) : null}
      {filtered.length === 0 ? <p className="muted">No change matches these filters.</p> : null}
    </div>
  );
}
