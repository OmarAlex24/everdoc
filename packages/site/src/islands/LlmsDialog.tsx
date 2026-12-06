import { BookOpenTextIcon, CheckIcon, ChevronDownIcon, CopyIcon, FileTextIcon, ListChecksIcon, PlugIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger } from "../components/ui/dialog.js";
import { Menu, MenuItem, MenuLinkItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu.js";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../components/ui/tabs.js";

export interface LlmsDialogProps {
  base: string;
  channel?: string;
  /** Site-relative `.md` sibling of the current page. */
  md?: string;
  /** Site-relative Agent Skill of the channel (`<channel>/skill.md`). */
  skill?: string;
  /** Configured public URL; the live origin is used once the page runs. */
  siteUrl?: string;
  serverName: string;
}

/** Writes text to the clipboard, falling back to a hidden textarea where the Clipboard API is unavailable. */
async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
}

/**
 * Copies the Markdown at `url`. The fetch goes inside a `ClipboardItem` where supported, so Safari
 * keeps the click's user activation while the page downloads.
 */
export async function copyFromUrl(url: string): Promise<void> {
  const text = () =>
    fetch(url).then((response) => {
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      return response.text();
    });
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text().then((body) => new Blob([body], { type: "text/plain" })) })]);
      return;
    } catch {
      // Older engines reject promised clipboard items: fetch first, then write.
    }
  }
  await writeClipboard(await text());
}

function useFlag(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  return [
    on,
    () => {
      setOn(true);
      setTimeout(() => setOn(false), 1400);
    },
  ];
}

function useCopy(value: string) {
  const [copied, flag] = useFlag();
  const copy = async () => {
    await writeClipboard(value);
    flag();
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

/**
 * The header's agent actions: "Connect agent" (copyable llms.txt, the channel dump, this page's
 * Markdown, and MCP client configs in a dialog) and "Copy page" (this page as Markdown in one click,
 * with a menu to view it, or open llms.txt and the channel's skill.md).
 */
export default function LlmsDialog({ base, channel, md, skill, siteUrl, serverName }: LlmsDialogProps) {
  const [origin, setOrigin] = useState(siteUrl ? siteUrl.replace(/\/+$/, "") : "");
  const [open, setOpen] = useState(false);
  const [copied, flagCopied] = useFlag();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setOrigin(`${window.location.origin}${base.replace(/\/+$/, "")}`);
    // Other buttons on the page ("Connect agent (MCP)" in the sidebar, the right rail) open this dialog by event;
    // one clicked before this island hydrated left a flag on <html>.
    const onOpen = () => {
      delete document.documentElement.dataset["openLlms"];
      setOpen(true);
    };
    if (document.documentElement.dataset["openLlms"] === "1") onOpen();
    window.addEventListener("everdoc:open-llms", onOpen);
    return () => window.removeEventListener("everdoc:open-llms", onOpen);
  }, [base]);

  const npx = JSON.stringify({ mcpServers: { [serverName]: { command: "npx", args: ["-y", "everdoc", "mcp", "--remote", origin || "<site-url>"] } } }, null, 2);
  const http = JSON.stringify({ mcpServers: { [serverName]: { type: "http", url: `${origin}/${channel ? `${channel}/` : ""}mcp` } } }, null, 2);
  const mdHref = md ? `${base}${md}` : undefined;

  const copyPage = async () => {
    if (!mdHref) return;
    try {
      await copyFromUrl(mdHref);
      setFailed(false);
      flagCopied();
    } catch {
      setFailed(true);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger render={<Button variant="outline" size="sm" aria-label="Connect agent" />}>
          <span className="agent-dot" aria-hidden="true" />
          <span className="max-lg:hidden">Connect agent</span>
        </DialogTrigger>
        <DialogPopup className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Connect an agent</DialogTitle>
            <DialogDescription>The same ground truth as plain text for any model, and as a live MCP server for agents.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-5">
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
            <div className="flex flex-col gap-3.5">
              <CopyRow label="llms.txt" hint="Site index" value={`${origin}/llms.txt`} />
              {channel ? <CopyRow label="llms-full.txt" hint={`Whole ${channel} channel`} value={`${origin}/${channel}/llms-full.txt`} /> : null}
              {skill ? <CopyRow label="skill.md" hint="Suggested rules as an Agent Skill" value={`${origin}/${skill}`} /> : null}
              {md ? <CopyRow label="This page as Markdown" hint=".md sibling" value={`${origin}/${md}`} /> : null}
              {channel ? <CopyRow label="snapshot.json" hint="The raw IR snapshot" value={`${origin}/${channel}/snapshot.json`} /> : null}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
      <div className="inline-flex max-md:hidden" role="group" aria-label="Page as Markdown">
        <Button variant="outline" size="sm" className="split-l" onClick={copyPage} disabled={!mdHref} aria-label={failed ? "Copying failed: open the Markdown instead" : "Copy page as Markdown"} title={mdHref ? undefined : "No Markdown version of this page"}>
          {copied ? <CheckIcon /> : <CopyIcon />}
          <span className="max-xl:hidden">{copied ? "Copied" : failed ? "Copy failed" : "Copy page"}</span>
        </Button>
        <Menu>
          <MenuTrigger render={<Button variant="outline" size="sm" className="split-r" aria-label="More page actions" />}>
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup>
            {mdHref ? (
              <MenuItem onClick={copyPage}>
                <CopyIcon />
                Copy page as Markdown
              </MenuItem>
            ) : null}
            {mdHref ? (
              <MenuLinkItem render={<a href={mdHref} target="_blank" rel="noopener" />}>
                <FileTextIcon />
                View as Markdown (.md)
              </MenuLinkItem>
            ) : null}
            <MenuLinkItem render={<a href={`${base}llms.txt`} target="_blank" rel="noopener" />}>
              <BookOpenTextIcon />
              Open llms.txt
            </MenuLinkItem>
            {skill ? (
              <MenuLinkItem render={<a href={`${base}${skill}`} target="_blank" rel="noopener" />}>
                <ListChecksIcon />
                Open skill.md
              </MenuLinkItem>
            ) : null}
            <MenuSeparator />
            <MenuItem onClick={() => setOpen(true)}>
              <PlugIcon />
              Connect agent (MCP)
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </>
  );
}
