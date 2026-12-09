/**
 * Site building blocks composed from coss ui primitives. Shared by server-rendered views
 * (no hydration) and islands, so everything here is plain props in, markup out.
 */
import { ArrowUpRightIcon, ChevronRightIcon, FileCode2Icon, GitPullRequestIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { KIND_BADGES, PROTOCOL_LABELS, entityProtocol, type DiffMark, type Protocol } from "../lib/protocol.js";
import type { LinkRef } from "../lib/types.js";
import { cn } from "../lib/utils.js";
import { Badge } from "./ui/badge.js";
import { buttonVariants } from "./ui/button.js";
import { Frame, FramePanel } from "./ui/frame.js";

export const protocolColor = (protocol: Protocol): string => `var(--p-${protocol})`;

/** Colored protocol dot, the only place protocol hue appears in chrome. */
export function ProtocolDot({ protocol, className }: { protocol: Protocol | undefined; className?: string }) {
  // `bg-p-<protocol>` classes are generated from the `@source inline(...)` list in global.css.
  return <span aria-hidden="true" className={cn("protocol-dot", protocol ? `bg-p-${protocol}` : "bg-muted-foreground/48", className)} />;
}

/** Outline badge with a protocol dot: entity kinds, trigger kinds, protocols. */
export function KindBadge({ kind, label, protocol, className }: { kind?: string; label?: string; protocol?: Protocol; className?: string }) {
  const resolved = protocol ?? (kind ? entityProtocol(kind) : undefined);
  const text = label ?? (kind ? (KIND_BADGES[kind as keyof typeof KIND_BADGES] ?? kind) : resolved ? PROTOCOL_LABELS[resolved] : "");
  return (
    <Badge variant="outline" className={cn("kind-badge", className)}>
      <ProtocolDot protocol={resolved} />
      {text}
    </Badge>
  );
}

const MARK_VARIANT = { added: "success", breaking: "error", changed: "warning", removed: "secondary" } as const;
const MARK_LABEL: Record<DiffMark, string> = { added: "Added", breaking: "Breaking", changed: "Changed", removed: "Removed" };
const MARK_GLYPH: Record<DiffMark, string> = { added: "+", breaking: "!", changed: "~", removed: "−" };

/** Diff marker: `+` added, `!` breaking, `~` changed, `−` removed, on coss status badges. */
export function DiffBadge({ mark, title, label, className }: { mark: DiffMark; title?: string; label?: boolean | string; className?: string }) {
  return (
    <Badge variant={MARK_VARIANT[mark]} title={title ?? MARK_LABEL[mark]} aria-label={title ?? MARK_LABEL[mark]} className={cn("font-mono tabular-nums", className)}>
      {MARK_GLYPH[mark]}
      {label ? <span className="font-sans">{label === true ? MARK_LABEL[mark] : label}</span> : null}
    </Badge>
  );
}

/** Monospace link to a file at the snapshot commit. */
export function SourceLink({ link, className, icon = true }: { link: LinkRef; className?: string; icon?: boolean }) {
  const classes = cn("ui-site", link.href && "transition-colors hover:text-foreground", className);
  const body = (
    <>
      {icon ? <FileCode2Icon aria-hidden="true" className="size-3.5 shrink-0 opacity-72" /> : null}
      <span className="truncate">{link.label}</span>
    </>
  );
  return link.href ? (
    <a className={classes} href={link.href} target="_blank" rel="noopener" title={`${link.label} (open at this commit)`}>
      {body}
    </a>
  ) : (
    <span className={classes}>{body}</span>
  );
}

/** Pull request or commit evidence as a small outline badge link. */
/**
 * A link to the repository host (commit, PR, release) that opens in a new tab, or plain text when
 * there is no URL (links stripped by `privacy.stripSourceLinks`, or no browsable remote).
 */
export function ExternalLink({ href, className, title, children }: { href: string | undefined; className?: string; title?: string; children: ReactNode }) {
  return href ? (
    <a href={href} className={className} title={title} target="_blank" rel="noopener">
      {children}
    </a>
  ) : (
    <span className={className} title={title}>
      {children}
    </span>
  );
}

/** `render` prop for a Badge that links to the repository host when `href` is known. */
export function externalRender(href: string | undefined, title?: string) {
  return href ? <a href={href} target="_blank" rel="noopener" title={title} /> : undefined;
}

export function EvidenceLink({ href, pr, sha, title }: { href: string | undefined; pr?: number; sha: string; title?: string }) {
  return (
    <Badge variant="outline" render={externalRender(href, title)} className="gap-1 font-mono text-muted-foreground">
      {pr !== undefined ? <GitPullRequestIcon /> : null}
      {pr !== undefined ? `#${pr}` : sha.slice(0, 7)}
    </Badge>
  );
}

/** Text with `backtick` spans (diff reasons, release notes) rendered as inline code. */
export function Ticks({ text }: { text: string }) {
  const parts = text.split(/`([^`]+)`/);
  if (parts.length === 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className="ui-site-2">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** Inline text link in the coss docs style. */
export function TextLink({ href, children, className, mono }: { href: string | undefined; children: ReactNode; className?: string; mono?: boolean }) {
  if (!href) return <span className={cn(mono && "font-mono", className)}>{children}</span>;
  return (
    <a href={href} className={cn("ui-site-3 hover:decoration-foreground/64", mono && "font-mono", className)}>
      {children}
    </a>
  );
}

export interface Crumb {
  label: string;
  href?: string;
}

/** Page title block: breadcrumb, an optional eyebrow (status pills), title, lede, metadata, and actions. */
export function PageHeader({ crumbs = [], eyebrow, title, lede, mono, meta, actions, children }: { crumbs?: Crumb[]; eyebrow?: ReactNode; title: ReactNode; lede?: ReactNode; mono?: boolean; meta?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex flex-col gap-3">
      {crumbs.length > 0 ? (
        <nav aria-label="Breadcrumb" className="ui-site-4">
          {crumbs.map((crumb, index) => (
            <span key={`${crumb.label}-${index}`} className="inline-flex items-center gap-1">
              {index > 0 ? <ChevronRightIcon aria-hidden="true" className="size-3.5 opacity-64" /> : null}
              {crumb.href ? (
                <a href={crumb.href} className="transition-colors hover:text-foreground">
                  {crumb.label}
                </a>
              ) : (
                <span className="text-foreground/80">{crumb.label}</span>
              )}
            </span>
          ))}
        </nav>
      ) : null}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2">
          {eyebrow}
          <h1 className={cn("ui-site-5 xl:text-4xl", mono && "ui-site-6 xl:text-3xl")}>{title}</h1>
          {lede ? <p className="max-w-3xl text-muted-foreground text-pretty sm:text-lg">{lede}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {meta ? <div className="ui-site-7">{meta}</div> : null}
      {children}
    </header>
  );
}

/** Section heading with an optional description and trailing action. */
export function SectionHeader({ id, title, description, action, className }: { id?: string; title: ReactNode; description?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-end justify-between gap-x-4 gap-y-1", className)}>
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={id} className="ui-site-8">
          {id ? (
            <a href={`#${id}`} className="hover:underline hover:underline-offset-4">
              {title}
            </a>
          ) : (
            title
          )}
        </h2>
        {description ? <p className="text-muted-foreground text-sm">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** Ghost "see all" link with an arrow, used as a section action. */
export function MoreLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "text-muted-foreground")}>
      {children}
      <ArrowUpRightIcon />
    </a>
  );
}

export interface StatItem {
  label: string;
  value: ReactNode;
  href?: string;
  protocol?: Protocol;
  hint?: ReactNode;
  added?: number;
  removed?: number;
  tone?: "error" | "warning" | "success";
}

/** Telemetry strip: one coss Frame, stats in a hairline grid. */
export function StatGrid({ items, className, columns = "sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" }: { items: StatItem[]; className?: string; columns?: string }) {
  return (
    <Frame className={className}>
      <FramePanel className="overflow-hidden p-0">
        <div className={cn("-me-px -mb-px grid grid-cols-2", columns)}>
        {items.map((item) => {
          const body = (
            <>
              <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
                {item.protocol ? <ProtocolDot protocol={item.protocol} /> : null}
                {item.label}
              </span>
              <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className={cn("ui-site-9", item.tone === "error" && "text-destructive-foreground", item.tone === "warning" && "text-warning-foreground", item.tone === "success" && "text-success-foreground")}>{item.value}</span>
                {item.added ? (
                  <Badge variant="success" size="sm" className="tabular-nums">
                    +{item.added.toLocaleString("en-US")}
                  </Badge>
                ) : null}
                {item.removed ? (
                  <Badge variant="secondary" size="sm" className="tabular-nums">
                    −{item.removed.toLocaleString("en-US")}
                  </Badge>
                ) : null}
              </span>
              {item.hint ? <span className="text-muted-foreground text-xs">{item.hint}</span> : null}
            </>
          );
          const classes = "flex min-w-0 flex-col gap-1.5 border-e border-b px-4 py-3.5";
          return item.href ? (
            <a key={item.label} href={item.href} className={cn(classes, "transition-colors hover:bg-[color-mix(in_srgb,var(--background),var(--color-black)_2%)] dark:hover:bg-[color-mix(in_srgb,var(--background),var(--color-white)_3%)]")}>
              {body}
            </a>
          ) : (
            <div key={item.label} className={classes}>
              {body}
            </div>
          );
        })}
        </div>
      </FramePanel>
    </Frame>
  );
}

/** Small "key: value" facts list. */
export function Facts({ items, className }: { items: Array<{ label: string; value: ReactNode; mono?: boolean }>; className?: string }) {
  if (items.length === 0) return null;
  return (
    <dl className={cn("grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm", className)}>
      {items.map((item) => (
        <div key={item.label} className="contents">
          <dt className="text-muted-foreground">{item.label}</dt>
          <dd className={cn("min-w-0 break-words", item.mono && "font-mono text-[0.8125rem]")}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Chip-like outline link (workspace names, groups, members). */
export function ChipLink({ href, children, mono = true, count }: { href?: string; children: ReactNode; mono?: boolean; count?: number }) {
  // `.chip-link` holds what tailwind-merge left of the outline/xs button utilities plus the chip's own (one class instead of ~200 characters per chip).
  const classes = cn(buttonVariants({ variant: "outline", size: "xs" }).split(" ").filter((name) => name.startsWith("ui-")).join(" "), "chip-link", mono && "font-mono");
  const body = (
    <>
      <span className="truncate">{children}</span>
      {count !== undefined ? <span className="text-muted-foreground tabular-nums">{count}</span> : null}
    </>
  );
  return href ? (
    <a href={href} className={classes}>
      {body}
    </a>
  ) : (
    <span className={cn(classes, "pointer-events-none")}>{body}</span>
  );
}

/** Proportional bar used for coverage meters and owner sizes. */
export function Meter({ parts, className, label }: { parts: Array<{ value: number; className: string }>; className?: string; label?: string }) {
  const total = parts.reduce((sum, part) => sum + part.value, 0) || 1;
  return (
    <div role="img" aria-label={label} className={cn("flex h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}>
      {parts.map((part, index) => (
        <span key={index} className={part.className} style={{ width: `${(part.value / total) * 100}%` } as CSSProperties} />
      ))}
    </div>
  );
}

/** Vertical numbered stepper on a hairline connector, for real sequences (a reading order, a quickstart). */
export function Stepper({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <ol className={cn("stepper", className)} aria-label={label}>
      {children}
    </ol>
  );
}

/** One step of a {@link Stepper}: its number, title, and body. */
export function Step({ n, title, children }: { n: number; title: ReactNode; children?: ReactNode }) {
  return (
    <li className="step">
      <span className="step-n" aria-hidden="true">
        {n}
      </span>
      <div className="min-w-0">
        <p className="step-t">{title}</p>
        {children}
      </div>
    </li>
  );
}

/** A plain code block with a language header; page-scripts adds its copy button. */
export function CodeBlock({ code, language }: { code: string; language: string }) {
  return (
    <div className="code-block">
      <div className="code-bar">
        <span>{language}</span>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export interface ShowcaseImage {
  url: string;
  width?: number;
  height?: number;
}

/**
 * A framed screenshot card: the app window on a muted backdrop (cropped to its top), then a caption
 * with a bold title. With both themes captured, the light or dark screenshot follows the site theme.
 */
export function ShowcaseCard({ id, href, light, dark, bar, title, description, badge, cta, clamp, alt = "", className, imageClassName }: { id?: string; href: string; light?: ShowcaseImage; dark?: ShowcaseImage; bar?: string; title: string; description?: string; badge?: string; cta?: string; clamp?: boolean; alt?: string; className?: string; imageClassName?: string }) {
  const images: Array<[ShowcaseImage, string]> = light && dark ? [[light, "dark:hidden"], [dark, "hidden dark:block"]] : light || dark ? [[(light ?? dark) as ShowcaseImage, ""]] : [];
  return (
    <a id={id} href={href} className={cn("showcase group block transition-shadow hover:shadow-md/5", className)}>
      {images.length > 0 ? (
        <div className="showcase-stage" data-crop="">
          <div className="showcase-window">
            {bar ? <div className="showcase-bar">{bar}</div> : null}
            {images.map(([image, theme]) => (
              <img key={image.url} src={image.url} alt={alt} loading="lazy" decoding="async" {...(image.width ? { width: image.width } : {})} {...(image.height ? { height: image.height } : {})} className={cn(theme, imageClassName)} />
            ))}
          </div>
        </div>
      ) : null}
      <div className="showcase-cap">
        <span className="flex items-center justify-between gap-3">
          <span className="group-hover:underline group-hover:underline-offset-4">{title}</span>
          {badge ? <Badge variant="outline">{badge}</Badge> : null}
          {cta ? <span className="showcase-cta">{cta}</span> : null}
        </span>
        {description ? <p className={clamp ? "line-clamp-2" : undefined}>{description}</p> : null}
      </div>
    </a>
  );
}
