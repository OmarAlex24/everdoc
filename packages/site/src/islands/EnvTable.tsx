import { useMemo, useState } from "react";
import { DIFF_GLYPHS, type DiffMark } from "../lib/protocol.js";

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
    <div>
      <div className="gt-filterbar">
        <input className="gt-input" type="search" placeholder={`Filter ${rows.length} variables`} value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Filter variables" />
        <div className="segmented" role="group" aria-label="Read phase">
          {[
            ["all", "All"],
            ["runtime", "Runtime"],
            ["build", "Build-time"],
          ].map(([value, label]) => (
            <button key={value} type="button" aria-pressed={phase === value} onClick={() => setPhase(value as string)}>
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="chip" aria-pressed={required} onClick={() => setRequired((value) => !value)} style={{ opacity: 1 }}>
          {required ? "Required only" : "Any requirement"}
        </button>
        <select className="gt-select" value={workspace} onChange={(event) => setWorkspace(event.target.value)} aria-label="Workspace">
          <option value="all">All workspaces</option>
          {workspaces.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        <span className="faint">{filtered.length} shown</span>
      </div>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Variable</th>
              <th>Phase</th>
              <th>Required</th>
              <th>Default</th>
              <th>Workspace</th>
              <th>Read at</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((row) => (
              <tr key={row.anchor} id={row.anchor}>
                <td>
                  <div className="gt-env-name">
                    {row.mark ? <span className={`dmark dmark-${row.mark}`}>{DIFF_GLYPHS[row.mark]}</span> : null}
                    <a className="mono" href={`#${row.anchor}`}>
                      {row.name}
                    </a>
                    {row.secret ? <span className="badge badge-neutral">secret</span> : null}
                  </div>
                  {row.description ? <div className="faint gt-env-desc">{row.description}</div> : null}
                </td>
                <td>
                  <span className="badge badge-neutral" title={`read via ${row.via}`}>
                    {row.phase === "both" ? "runtime + build" : row.phase === "build" ? "build-time" : "runtime"}
                  </span>
                  <div className="faint gt-env-via mono">{row.via}</div>
                </td>
                <td>{row.required ? <span className="badge" style={{ ["--c" as string]: "var(--d-breaking)" }}>required</span> : <span className="faint">optional</span>}</td>
                <td>{row.default !== undefined ? <code>{row.default}</code> : <span className="faint">—</span>}</td>
                <td>{row.workspaceHref ? <a className="link" href={row.workspaceHref}>{row.workspace}</a> : (row.workspace ?? "")}</td>
                <td>
                  <div className="gt-env-readers">
                    {row.readers.map((reader, index) =>
                      reader.href ? (
                        <a key={`${reader.label}-${index}`} className="src" href={reader.href} target="_blank" rel="noopener" title={reader.title}>
                          {reader.label}
                        </a>
                      ) : (
                        <span key={`${reader.label}-${index}`} className="src">
                          {reader.label}
                        </span>
                      ),
                    )}
                    {row.readerTotal > row.readers.length ? <span className="faint">+{row.readerTotal - row.readers.length} more</span> : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
