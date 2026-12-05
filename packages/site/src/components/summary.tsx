/** AI summary callout: model-written prose from the optional `summaries.json` overlay. */
import { BotIcon } from "lucide-react";
import { cn } from "../lib/utils.js";

export function AiSummary({ text, model, className, size = "default" }: { text: string | undefined; model: string | undefined; className?: string; size?: "default" | "lg" }) {
  if (!text) return null;
  const help = `Written by ${model ?? "a language model"} from this snapshot's structure and cached by content hash: regenerated only when that structure changes. Everything else on this page is compiled from code.`;
  return (
    <aside aria-label="AI summary" className={cn("flex gap-3 rounded-xl border bg-card px-4 py-3 text-card-foreground shadow-xs/5 not-dark:bg-clip-padding", className)}>
      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border bg-muted/72 text-muted-foreground dark:bg-muted/48">
        <BotIcon className="size-3.5" aria-hidden="true" />
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <p className={cn("text-pretty leading-relaxed", size === "lg" ? "text-[0.9375rem]" : "text-sm")}>{text}</p>
        <span className="w-fit cursor-help text-muted-foreground text-xs" title={help}>
          AI summary · cached
        </span>
      </div>
    </aside>
  );
}
