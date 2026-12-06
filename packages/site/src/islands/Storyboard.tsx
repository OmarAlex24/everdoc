/**
 * Visual walkthrough storyboard: a framed screenshot showcase (the app window on a muted backdrop,
 * a Zoom pill, and a caption) that follows the site theme (with a manual light/dark switch), ←/→
 * step-through, a filmstrip, a zoom lightbox, and a side-by-side comparison with another channel's
 * capture of the same step. Steps are deep-linkable (`#<step-id>`), also from the page's right rail.
 */
import { ArrowLeftIcon, ArrowRightIcon, Maximize2Icon, MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogDescription, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../components/ui/dialog.js";
import { Kbd } from "../components/ui/kbd.js";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group.js";
import type { StoryboardFlow, StoryboardImage, StoryboardStep } from "../lib/insights.js";
import { cn } from "../lib/utils.js";

type Theme = "light" | "dark";
type View = "current" | "other" | "split";

export interface StoryboardCompare {
  channelLabel: string;
  /** The other channel's screenshots, by step ID. */
  steps: Record<string, { light?: StoryboardImage; dark?: StoryboardImage }>;
}

export interface StoryboardProps {
  flow: StoryboardFlow;
  channelLabel: string;
  compare?: StoryboardCompare;
}

function pick(images: { light?: StoryboardImage; dark?: StoryboardImage } | undefined, theme: Theme): StoryboardImage | undefined {
  if (!images) return undefined;
  return images[theme] ?? images.light ?? images.dark;
}

function useSiteTheme(): Theme {
  const [theme, setTheme] = useState<Theme>("light");
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setTheme(root.dataset["theme"] === "dark" ? "dark" : "light");
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/** A stage screenshot in its app window: the active step loads first (`fetchpriority="high"`); every other image is lazy. */
function Shot({ image, alt, eager, bar, className }: { image: StoryboardImage; alt: string; eager?: boolean; bar?: string; className?: string }) {
  return (
    <span className="showcase-window">
      {bar ? <span className="showcase-bar">{bar}</span> : null}
      <img src={image.url} alt={alt} {...(image.width ? { width: image.width } : {})} {...(image.height ? { height: image.height } : {})} loading={eager ? "eager" : "lazy"} fetchPriority={eager ? "high" : "auto"} decoding="async" className={className} />
    </span>
  );
}

export default function Storyboard({ flow, channelLabel, compare }: StoryboardProps) {
  const steps = flow.steps;
  const [index, setIndex] = useState(0);
  const [override, setOverride] = useState<Theme | undefined>(undefined);
  const [view, setView] = useState<View>("current");
  const [zoom, setZoom] = useState(false);
  const siteTheme = useSiteTheme();
  const theme = override ?? siteTheme;
  const step = steps[index] as StoryboardStep;
  const hasBothThemes = useMemo(() => steps.some((item) => item.light && item.dark), [steps]);
  const other = compare?.steps[step.id];
  const canCompare = Boolean(compare && pick(other, theme));
  const activeView: View = canCompare ? view : "current";
  const current = pick(step, theme);
  const shown = activeView === "other" ? pick(other, theme) : current;

  const go = useCallback((next: number) => setIndex(Math.max(0, Math.min(steps.length - 1, next))), [steps.length]);

  // Deep links: `#<step-id>` selects a step on load; selection updates the hash.
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    const found = steps.findIndex((item) => item.id === id);
    if (found >= 0) setIndex(found);
  }, [steps]);
  useEffect(() => {
    // The right rail lists the steps as `#<step-id>` links.
    const onHash = () => {
      const found = steps.findIndex((item) => item.id === decodeURIComponent(window.location.hash.slice(1)));
      if (found >= 0) setIndex(found);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [steps]);
  useEffect(() => {
    if (window.location.hash.slice(1) !== step.id && (index > 0 || window.location.hash)) history.replaceState(null, "", `#${step.id}`);
    window.dispatchEvent(new CustomEvent("everdoc:toc", { detail: step.id }));
  }, [index, step.id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (document.querySelector("[data-slot=dialog-popup]") && !zoom) return;
      if (event.key === "ArrowRight") go(index + 1);
      else if (event.key === "ArrowLeft") go(index - 1);
      else if (event.key === "Home") go(0);
      else if (event.key === "End") go(steps.length - 1);
      else return;
      event.preventDefault();
    };
    // Capture phase: the lightbox dialog handles keys itself and would otherwise swallow ← and →.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [go, index, steps.length, zoom]);

  const alt = `${flow.title}, step ${index + 1}: ${step.title}`;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-baseline gap-2 text-sm">
          <span className="font-medium tabular-nums">
            Step {index + 1} of {steps.length}
          </span>
          <span className="text-muted-foreground">{activeView === "split" ? `${channelLabel} and ${compare?.channelLabel}` : activeView === "other" ? compare?.channelLabel : channelLabel}</span>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {canCompare ? (
            <ToggleGroup size="sm" variant="outline" value={[activeView]} onValueChange={(value) => value.length > 0 && setView(value[0] as View)} aria-label="Compare channels">
              <ToggleGroupItem value="current" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
                {channelLabel}
              </ToggleGroupItem>
              <ToggleGroupItem value="other" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
                {compare?.channelLabel}
              </ToggleGroupItem>
              <ToggleGroupItem value="split" className="px-2.5 text-xs not-data-pressed:text-muted-foreground">
                Side by side
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
          {hasBothThemes ? (
            <ToggleGroup size="sm" variant="outline" value={[override ?? "auto"]} onValueChange={(value) => value.length > 0 && setOverride(value[0] === "auto" ? undefined : (value[0] as Theme))} aria-label="Screenshot theme">
              <ToggleGroupItem value="auto" aria-label="Follow the site theme" title="Follow the site theme" className="not-data-pressed:text-muted-foreground">
                <MonitorIcon />
              </ToggleGroupItem>
              <ToggleGroupItem value="light" aria-label="Light screenshots" title="Light" className="not-data-pressed:text-muted-foreground">
                <SunIcon />
              </ToggleGroupItem>
              <ToggleGroupItem value="dark" aria-label="Dark screenshots" title="Dark" className="not-data-pressed:text-muted-foreground">
                <MoonIcon />
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null}
        </div>
      </div>

      <figure className="showcase">
        <div className="showcase-stage">
          {activeView === "split" && current ? (
            <div className="grid w-full grid-cols-1 gap-6 md:grid-cols-2">
              {[
                { label: channelLabel, image: current },
                { label: compare?.channelLabel ?? "", image: pick(other, theme) as StoryboardImage },
              ].map((side) => (
                <div key={side.label} className="flex flex-col items-center gap-2.5">
                  <Shot image={side.image} alt={`${alt} (${side.label})`} className="max-h-[52vh]" />
                  <span className="font-medium text-muted-foreground text-xs">{side.label}</span>
                </div>
              ))}
            </div>
          ) : shown ? (
            <>
              <button type="button" onClick={() => setZoom(true)} className="max-w-full cursor-zoom-in rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Zoom: ${alt}`}>
                <Shot image={shown} alt={alt} eager {...(step.route ? { bar: step.route.label } : {})} />
              </button>
              <button type="button" onClick={() => setZoom(true)} className="showcase-zoom" aria-label="Zoom the screenshot">
                <Maximize2Icon className="size-3" aria-hidden="true" />
                Zoom
              </button>
            </>
          ) : null}
        </div>
        <figcaption className="showcase-cap">
          <h2>{step.title}</h2>
          {step.caption ? <p>{step.caption}</p> : null}
        </figcaption>
      </figure>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {step.route ? (
            <Badge variant="outline" className="font-mono" render={step.route.href ? <a href={step.route.href} /> : undefined}>
              {step.route.label}
            </Badge>
          ) : null}
          {step.entity ? (
            <Badge variant="outline" className="gap-1.5" render={step.entity.href ? <a href={step.entity.href} /> : undefined}>
              <span className="text-muted-foreground">{step.entity.kind}</span>
              <span className="font-mono">{step.entity.label}</span>
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => go(index - 1)} disabled={index === 0} aria-label="Previous step">
            <ArrowLeftIcon />
            Previous
            <Kbd className="max-sm:hidden">←</Kbd>
          </Button>
          <Button variant="outline" size="sm" onClick={() => go(index + 1)} disabled={index === steps.length - 1} aria-label="Next step">
            Next
            <Kbd className="max-sm:hidden">→</Kbd>
            <ArrowRightIcon />
          </Button>
        </div>
      </div>

      <ol className="-mx-1 flex snap-x gap-2 overflow-x-auto px-1 pt-1 pb-2 [scrollbar-width:thin]" aria-label="Steps">
        {steps.map((item, position) => {
          const thumb = pick(item, theme);
          return (
            <li key={item.id} className="shrink-0 snap-start">
              <button
                type="button"
                onClick={() => go(position)}
                aria-current={position === index ? "step" : undefined}
                aria-label={`Step ${position + 1}: ${item.title}`}
                className={cn("flex w-40 flex-col gap-1.5 rounded-xl border bg-background p-1.5 text-start shadow-xs/5 outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring", position === index && "border-primary/48 ring-1 ring-primary/24")}
              >
                {thumb ? <img src={thumb.url} alt="" loading="lazy" decoding="async" {...(thumb.width ? { width: thumb.width } : {})} {...(thumb.height ? { height: thumb.height } : {})} className="aspect-[16/10] h-auto w-full rounded-md border bg-muted object-cover object-top" /> : null}
                <span className="flex items-baseline gap-1.5 px-0.5 text-xs">
                  <span className="text-muted-foreground tabular-nums">{position + 1}</span>
                  <span className="truncate font-medium">{item.title}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <Dialog open={zoom} onOpenChange={setZoom}>
        <DialogPopup className="sm:max-w-[min(96vw,1600px)]" bottomStickOnMobile={false}>
          <DialogHeader>
            <DialogTitle>{step.title}</DialogTitle>
            <DialogDescription>
              Step {index + 1} of {steps.length} · {activeView === "other" ? compare?.channelLabel : channelLabel} · use ← and → to move between steps
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex justify-center">{shown ? <img src={shown.url} alt={alt} loading="lazy" decoding="async" className="h-auto max-w-full rounded-lg border" /> : null}</DialogPanel>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
