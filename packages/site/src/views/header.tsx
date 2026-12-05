import { CodeIcon, FileTextIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ExternalLink, PageHeader, type Crumb } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";
import { buttonVariants } from "../components/ui/button.js";
import type { ChannelContext } from "../lib/context.js";
import { formatDate } from "../lib/page.js";
import type { LinkRef } from "../lib/types.js";

/** Page header of a channel page: breadcrumb from the channel root, provenance, Source and Markdown actions. */
export function DocHeader({ ctx, crumbs = [], title, lede, md, source, mono, actions, children }: { ctx?: ChannelContext; crumbs?: Crumb[]; title: ReactNode; lede?: ReactNode; md?: string | undefined; source?: LinkRef | undefined; mono?: boolean; actions?: ReactNode; children?: ReactNode }) {
  const meta = ctx?.snapshot.meta;
  return (
    <PageHeader
      crumbs={ctx ? [{ label: ctx.label, href: ctx.url() }, ...crumbs] : crumbs}
      title={title}
      {...(lede ? { lede } : {})}
      {...(mono ? { mono } : {})}
      actions={
        actions || source?.href || md ? (
          <>
            {actions}
            {source?.href ? (
              <a className={buttonVariants({ variant: "outline", size: "sm" })} href={source.href} target="_blank" rel="noopener">
                <CodeIcon />
                Source
              </a>
            ) : null}
            {md ? (
              <a className={buttonVariants({ variant: "outline", size: "sm" })} href={`${ctx?.base ?? "/"}${md}`} title="This page as Markdown">
                <FileTextIcon />
                Markdown
              </a>
            ) : null}
          </>
        ) : undefined
      }
      meta={
        meta && ctx ? (
          <>
            <Badge variant="outline" className="gap-1.5">
              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
              {ctx.label}
              {meta.ref ? <span className="font-mono text-muted-foreground">{meta.ref}</span> : null}
            </Badge>
            <ExternalLink className="font-mono transition-colors hover:text-foreground" href={ctx.treeUrl} title={meta.commit}>
              {meta.commit.slice(0, 12)}
            </ExternalLink>
            {meta.committedAt ? <span>· {formatDate(meta.committedAt)}</span> : null}
          </>
        ) : undefined
      }
    >
      {children}
    </PageHeader>
  );
}
