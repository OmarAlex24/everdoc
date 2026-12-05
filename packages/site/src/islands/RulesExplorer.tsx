/** `/rules`: suggested engineering rules by category, with evidence and one-click exports for agents. */
import { CheckIcon, CopyIcon, FileTextIcon, GitPullRequestIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "../components/ui/accordion.js";
import { Badge } from "../components/ui/badge.js";
import { Button, buttonVariants } from "../components/ui/button.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from "../components/ui/frame.js";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs.js";
import type { RuleView } from "../lib/insights.js";
import { cn } from "../lib/utils.js";

export interface RuleExport {
  /** Button label, e.g. `Copy AGENTS.md`. */
  label: string;
  /** Where the copied text goes, e.g. `AGENTS.md`. */
  target: string;
  text: string;
}

const CATEGORIES: Array<{ value: string; label: string }> = [
  { value: "all", label: "All" },
  { value: "boundary", label: "Boundary" },
  { value: "contract", label: "Contract" },
  { value: "co-change", label: "Co-change" },
  { value: "hotspot", label: "Hotspot" },
  { value: "docs-hygiene", label: "Docs" },
];

const SEVERITY = { error: { variant: "error", label: "Must fix" }, warning: { variant: "warning", label: "Warning" }, info: { variant: "info", label: "Guidance" } } as const;

function CopyButton({ item }: { item: RuleExport }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(item.text);
    } catch {
      const area = document.createElement("textarea");
      area.value = item.text;
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <Button variant="outline" size="sm" onClick={copy} title={`Copy for ${item.target}`} aria-live="polite">
      {copied ? <CheckIcon /> : <CopyIcon />}
      {copied ? "Copied" : item.label}
    </Button>
  );
}

export default function RulesExplorer({ rules, exports, rawHref, skillHref }: { rules: RuleView[]; exports: RuleExport[]; rawHref: string; skillHref: string }) {
  const [category, setCategory] = useState("all");
  const counts = useMemo(() => {
    const map = new Map<string, number>([["all", rules.length]]);
    for (const rule of rules) map.set(rule.category, (map.get(rule.category) ?? 0) + 1);
    return map;
  }, [rules]);
  const shown = category === "all" ? rules : rules.filter((rule) => rule.category === category);

  return (
    <div className="flex flex-col gap-6">
      <Frame>
        <FrameHeader className="pb-3">
          <FrameTitle className="text-base">Use these rules in your agent</FrameTitle>
          <FrameDescription>Copy every rule as a drop-in file. Regenerate on each build instead of editing by hand.</FrameDescription>
        </FrameHeader>
        <FramePanel className="flex flex-wrap items-center gap-2 p-3">
          {exports.map((item) => (
            <CopyButton key={item.label} item={item} />
          ))}
          <span className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden="true" />
          <a className={buttonVariants({ variant: "ghost", size: "sm" })} href={rawHref}>
            <FileTextIcon />
            rules.md
          </a>
          <a className={buttonVariants({ variant: "ghost", size: "sm" })} href={skillHref}>
            <FileTextIcon />
            skill.md
          </a>
        </FramePanel>
      </Frame>

      <Tabs value={category} onValueChange={(value) => setCategory(String(value))}>
        <div className="-mx-1 overflow-x-auto px-1 pb-1">
          <TabsList aria-label="Rule category">
            {CATEGORIES.filter((item) => item.value === "all" || counts.get(item.value)).map((item) => (
              <TabsTab key={item.value} value={item.value} className="gap-1.5">
                {item.label}
                <span className="text-muted-foreground/72 text-xs tabular-nums">{counts.get(item.value) ?? 0}</span>
              </TabsTab>
            ))}
          </TabsList>
        </div>
      </Tabs>

      {shown.length === 0 ? (
        <Empty className="py-12">
          <EmptyHeader>
            <EmptyTitle>No rules yet</EmptyTitle>
            <EmptyDescription>Rules come from insights computed at extraction. Re-extract this channel with the current Groundtruth to generate them.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Frame>
          <FramePanel className="px-5 py-1">
            <Accordion multiple>
              {shown.map((rule) => (
                <AccordionItem key={rule.id} value={rule.id}>
                  <AccordionTrigger className="gap-3">
                    <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <span className="flex flex-wrap items-center gap-2">
                        <Badge variant={SEVERITY[rule.severity].variant}>{SEVERITY[rule.severity].label}</Badge>
                        <span className="font-medium text-sm">{rule.title.replace(/`/g, "")}</span>
                      </span>
                      <span className="font-normal text-muted-foreground text-sm">{rule.statement.replace(/`/g, "")}</span>
                    </span>
                    <span className="hidden shrink-0 flex-col items-end gap-0.5 text-xs sm:flex">
                      <span className="font-semibold text-foreground tabular-nums">{rule.confidenceLabel}</span>
                      <span className="font-normal text-muted-foreground tabular-nums">{rule.evidenceCount.toLocaleString("en-US")} observed</span>
                    </span>
                  </AccordionTrigger>
                  <AccordionPanel className="flex flex-col gap-3">
                    <p>{rule.rationale}</p>
                    <p className="text-xs sm:hidden">
                      Confidence {rule.confidenceLabel} · {rule.evidenceCount.toLocaleString("en-US")} observed
                    </p>
                    {rule.evidence.length > 0 ? (
                      <ul className="flex flex-col gap-1.5 border-s ps-3">
                        {rule.evidence.map((item, index) => (
                          <li key={index} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-foreground/88">
                            <span>{item.text}</span>
                            {item.commit ? (
                              <Badge variant="outline" className="gap-1 font-mono text-muted-foreground" render={item.commit.href ? <a href={item.commit.href} target="_blank" rel="noopener" title={item.commit.title} /> : undefined}>
                                {item.commit.label.startsWith("#") ? <GitPullRequestIcon /> : null}
                                {item.commit.label}
                              </Badge>
                            ) : null}
                            {item.commit ? <span className="text-muted-foreground text-xs tabular-nums">{item.commit.date}</span> : null}
                            {item.link && item.link.label !== item.text ? (
                              item.link.href ? (
                                <a href={item.link.href} className={cn("break-all font-mono text-muted-foreground text-xs underline decoration-foreground/16 underline-offset-4 hover:text-foreground")} {...(/^https?:/.test(item.link.href) ? { target: "_blank", rel: "noopener" } : {})}>
                                  {item.link.label}
                                </a>
                              ) : (
                                <span className="break-all font-mono text-muted-foreground text-xs">{item.link.label}</span>
                              )
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </AccordionPanel>
                </AccordionItem>
              ))}
            </Accordion>
          </FramePanel>
        </Frame>
      )}
    </div>
  );
}
