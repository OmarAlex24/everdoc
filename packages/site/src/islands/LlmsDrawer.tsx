import { useEffect, useRef, useState } from "react";
import { CheckIcon, CloseIcon, CopyIcon } from "./icons.js";

export interface LlmsDrawerProps {
  base: string;
  channel?: string;
  /** Site-relative `.md` sibling of the current page. */
  md?: string;
  /** Configured public URL; the live origin is used once the page runs. */
  siteUrl?: string;
  serverName: string;
}

function CopyRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const area = document.createElement("textarea");
      area.value = value;
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  const multiline = value.includes("\n");
  return (
    <div className="gt-copy-row">
      <div className="gt-copy-head">
        <span>{label}</span>
        {hint ? <span className="faint">{hint}</span> : null}
        <button type="button" className="btn gt-copy-btn" onClick={copy} aria-label={`Copy ${label}`}>
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {multiline ? <pre className="gt-copy-value">{value}</pre> : <code className="gt-copy-value">{value}</code>}
    </div>
  );
}

/** "For LLMs & MCP": one-click copies of llms.txt, the channel dump, this page's Markdown, and MCP configs. */
export default function LlmsDrawer({ base, channel, md, siteUrl, serverName }: LlmsDrawerProps) {
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState(siteUrl ? siteUrl.replace(/\/+$/, "") : "");
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOrigin(`${window.location.origin}${base.replace(/\/+$/, "")}`);
  }, [base]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    const onClick = (event: MouseEvent) => {
      if (panel.current && !panel.current.contains(event.target as Node) && !(event.target as HTMLElement).closest(".gt-llms-trigger")) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, [open]);

  const config = JSON.stringify({ mcpServers: { [serverName]: { command: "npx", args: ["-y", "groundtruth", "mcp", "--remote", origin || "<site-url>"] } } }, null, 2);
  const http = JSON.stringify({ mcpServers: { [serverName]: { type: "http", url: `${origin}/${channel ? `${channel}/` : ""}mcp` } } }, null, 2);

  return (
    <div className="gt-llms">
      <button type="button" className="btn gt-llms-trigger" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((value) => !value)}>
        <span className="hide-sm">For LLMs</span>
        <span className="show-sm">LLM</span>
      </button>
      {open ? (
        <div className="popover gt-llms-panel" ref={panel} role="dialog" aria-label="For LLMs and MCP">
          <header>
            <div>
              <strong>For LLMs &amp; MCP</strong>
              <p className="faint">The same ground truth, as plain text and as a live MCP server.</p>
            </div>
            <button type="button" className="btn btn-icon" aria-label="Close" onClick={() => setOpen(false)}>
              <CloseIcon />
            </button>
          </header>
          <CopyRow label="llms.txt" hint="site index" value={`${origin}/llms.txt`} />
          {channel ? <CopyRow label="llms-full.txt" hint={`whole ${channel} channel`} value={`${origin}/${channel}/llms-full.txt`} /> : null}
          {md ? <CopyRow label="This page as Markdown" value={`${origin}/${md}`} /> : null}
          <CopyRow label="MCP over HTTP" hint="Streamable HTTP" value={http} />
          <CopyRow label="MCP via npx" hint="stdio proxy" value={config} />
        </div>
      ) : null}
    </div>
  );
}
