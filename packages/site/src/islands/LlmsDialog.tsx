import { BotIcon, CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "../components/ui/dialog.js";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../components/ui/tabs.js";

export interface LlmsDialogProps {
  base: string;
  channel?: string;
  /** Site-relative `.md` sibling of the current page. */
  md?: string;
  /** Configured public URL; the live origin is used once the page runs. */
  siteUrl?: string;
  serverName: string;
}

function useCopy(value: string) {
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
  return { copied, copy };
}

function CopyRow({ label, hint, value }: { label: string; hint?: string; value: string }) {
  const { copied, copy } = useCopy(value);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-medium text-sm">{label}</span>
        {hint ? <span className="text-muted-foreground text-xs">{hint}</span> : null}
      </div>
      <div className="flex items-center gap-2 rounded-lg border bg-muted/48 py-1 ps-3 pe-1">
        <code className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]" title={value}>
          {value}
        </code>
        <Button variant="ghost" size="icon-sm" onClick={copy} aria-label={`Copy ${label}`}>
          {copied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
    </div>
  );
}

function CopyBlock({ value, label }: { value: string; label: string }) {
  const { copied, copy } = useCopy(value);
  return (
    <div className="relative rounded-xl border bg-code">
      <pre className="overflow-x-auto px-4 py-3.5 font-mono text-[0.8125rem] leading-6">{value}</pre>
      <Button variant="ghost" size="icon-sm" className="absolute end-1.5 top-1.5" onClick={copy} aria-label={`Copy ${label}`}>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  );
}

/** "LLMs & MCP": copyable llms.txt, the channel dump, this page's Markdown, and MCP client configs. */
export default function LlmsDialog({ base, channel, md, siteUrl, serverName }: LlmsDialogProps) {
  const [origin, setOrigin] = useState(siteUrl ? siteUrl.replace(/\/+$/, "") : "");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOrigin(`${window.location.origin}${base.replace(/\/+$/, "")}`);
    // Other buttons on the page (e.g. "Connect MCP") open this dialog by event.
    const onOpen = () => setOpen(true);
    window.addEventListener("everdoc:open-llms", onOpen);
    return () => window.removeEventListener("everdoc:open-llms", onOpen);
  }, [base]);

  const npx = JSON.stringify({ mcpServers: { [serverName]: { command: "npx", args: ["-y", "everdoc", "mcp", "--remote", origin || "<site-url>"] } } }, null, 2);
  const http = JSON.stringify({ mcpServers: { [serverName]: { type: "http", url: `${origin}/${channel ? `${channel}/` : ""}mcp` } } }, null, 2);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant="outline" size="sm" aria-label="LLMs and MCP" />}>
        <BotIcon />
        <span className="hidden sm:inline">LLMs &amp; MCP</span>
      </DialogTrigger>
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>LLMs &amp; MCP</DialogTitle>
          <DialogDescription>The same ground truth as plain text for any model, and as a live MCP server for agents.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-5">
          <div className="flex flex-col gap-3.5">
            <CopyRow label="llms.txt" hint="Site index" value={`${origin}/llms.txt`} />
            {channel ? <CopyRow label="llms-full.txt" hint={`Whole ${channel} channel`} value={`${origin}/${channel}/llms-full.txt`} /> : null}
            {md ? <CopyRow label="This page as Markdown" hint=".md sibling" value={`${origin}/${md}`} /> : null}
          </div>
          <div className="flex flex-col gap-2">
            <span className="font-medium text-sm">MCP client config</span>
            <Tabs defaultValue="http">
              <TabsList>
                <TabsTab value="http">Streamable HTTP</TabsTab>
                <TabsTab value="npx">stdio via npx</TabsTab>
              </TabsList>
              <TabsPanel value="http">
                <CopyBlock label="MCP over HTTP config" value={http} />
              </TabsPanel>
              <TabsPanel value="npx">
                <CopyBlock label="MCP via npx config" value={npx} />
              </TabsPanel>
            </Tabs>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
