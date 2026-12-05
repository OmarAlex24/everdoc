/**
 * What `complete` and `partial` mean for a traced flow, in plain words, everywhere a flow's
 * completeness is shown: badges with a tooltip (islands), a title fallback (static pages), and a
 * legend on the flow pages.
 */
import { CircleCheckIcon, CircleDashedIcon } from "lucide-react";
import { cn } from "../lib/utils.js";
import { Badge } from "./ui/badge.js";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "./ui/tooltip.js";

export const COMPLETENESS_HELP = {
  complete: "Every hop from trigger to terminal handler was resolved statically.",
  partial: "Traced statically until a dynamic runtime boundary (such as dependency injection or dynamic dispatch); Everdoc stops honestly instead of guessing.",
} as const;

function badgeText(complete: boolean, unresolved: number | undefined): string {
  return complete ? "complete" : `partial${unresolved ? ` · ${unresolved} unresolved` : ""}`;
}

/** Completeness badge; `tooltip` needs hydration (islands), otherwise the help is a native title. */
/** `help: false` leaves the explanation out (lists already show the legend). */
export function CompletenessBadge({ completeness, unresolved, tooltip = false, help: explain = true, size, className }: { completeness: string | undefined; unresolved?: number; tooltip?: boolean; help?: boolean; size?: "sm"; className?: string }) {
  const complete = completeness === "complete";
  const help = complete ? COMPLETENESS_HELP.complete : COMPLETENESS_HELP.partial;
  const badge = (
    <Badge variant={complete ? "success" : "warning"} {...(size ? { size } : {})} className={cn(explain && "cursor-help", className)} {...(tooltip || !explain ? {} : { title: help })}>
      {badgeText(complete, unresolved)}
    </Badge>
  );
  if (!tooltip || !explain) return badge;
  return (
    <TooltipProvider delay={150}>
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" tabIndex={0} aria-label={`${badgeText(complete, unresolved)}: ${help}`} />}>{badge}</TooltipTrigger>
        <TooltipPopup className="max-w-72 text-pretty">{help}</TooltipPopup>
      </Tooltip>
    </TooltipProvider>
  );
}

/** Two-line legend for flow lists and flow pages (static, no hydration needed). */
export function CompletenessLegend({ complete, total, className }: { complete?: number; total?: number; className?: string }) {
  const items = [
    { key: "complete" as const, icon: <CircleCheckIcon className="size-4 text-success" aria-hidden="true" />, label: "Complete", count: complete },
    { key: "partial" as const, icon: <CircleDashedIcon className="size-4 text-warning" aria-hidden="true" />, label: "Partial", count: total !== undefined && complete !== undefined ? total - complete : undefined },
  ];
  return (
    <dl className={cn("grid gap-x-6 gap-y-3 rounded-xl border bg-card px-4 py-3 not-dark:bg-clip-padding text-sm shadow-xs/5 md:grid-cols-2", className)} aria-label="What flow completeness means">
      {items.map((item) => (
        <div key={item.key} className="flex gap-2.5">
          <span className="mt-0.5 shrink-0">{item.icon}</span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <dt className="flex items-center gap-2 font-medium">
              {item.label}
              {item.count !== undefined ? <span className="font-normal text-muted-foreground text-xs tabular-nums">{item.count.toLocaleString("en-US")} flows</span> : null}
            </dt>
            <dd className="text-muted-foreground text-xs leading-relaxed">{COMPLETENESS_HELP[item.key]}</dd>
          </div>
        </div>
      ))}
    </dl>
  );
}
