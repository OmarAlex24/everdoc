import { cn } from "../lib/utils.js";

export interface NavItem {
  href: string;
  label: string;
  count?: number;
  /** Secondary text instead of a count (e.g. a compare pair). */
  detail?: string;
  active?: boolean;
  mono?: boolean;
}

export interface NavGroup {
  title: string;
  href?: string;
  items: NavItem[];
}

const field = (text: string) => text.replace(/[\t\n\r]+/g, " ");

/**
 * The navigation as one string for an island prop (the mobile sheet): a `#title<TAB>href` line per
 * group, then `label<TAB>href<TAB>count<TAB>flags<TAB>detail` per item (flags: `a` active, `m` mono).
 * Astro would otherwise wrap and escape every field of every item on every page.
 */
export function packNav(groups: readonly NavGroup[]): string {
  return groups
    .flatMap((group) => [
      `#${[group.title, group.href ?? ""].map(field).join("\t")}`.replace(/\t$/, ""),
      ...group.items.map((item) => [item.label, item.href, item.count !== undefined ? String(item.count) : "", `${item.active ? "a" : ""}${item.mono ? "m" : ""}`, item.detail ?? ""].map(field).join("\t").replace(/\t+$/, "")),
    ])
    .join("\n");
}

export function unpackNav(text: string): NavGroup[] {
  const groups: NavGroup[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) {
      const [title = "", href = ""] = line.slice(1).split("\t");
      groups.push({ title, ...(href ? { href } : {}), items: [] });
      continue;
    }
    const [label = "", href = "", count = "", flags = "", detail = ""] = line.split("\t");
    groups.at(-1)?.items.push({ label, href, ...(count ? { count: Number(count) } : {}), ...(detail ? { detail } : {}), ...(flags.includes("a") ? { active: true } : {}), ...(flags.includes("m") ? { mono: true } : {}) });
  }
  return groups;
}

/** Docs sidebar navigation, in the coss docs sidebar style. Rendered statically and inside the mobile sheet. */
export default function SidebarNav({ groups, className }: { groups: NavGroup[]; className?: string }) {
  return (
    <nav aria-label="Site" className={cn("flex flex-col gap-2", className)}>
      {groups.map((group) => (
        <div key={group.title} className="relative flex w-full min-w-0 flex-col gap-1 p-2">
          <div className="ui-nav">
            {group.href ? (
              <a href={group.href} className="transition-colors hover:text-foreground/72">
                {group.title}
              </a>
            ) : (
              group.title
            )}
          </div>
          <ul className="flex w-full min-w-0 flex-col gap-0.5 text-sm">
            {group.items.map((item) => (
              <li key={`${item.href}-${item.label}`}>
                <a
                  href={item.href}
                  aria-current={item.active ? "page" : undefined}
                  className={cn(
                    "ui-nav-2 hover:text-sidebar-accent-foreground",
                    item.active && "ui-nav-3",
                  )}
                >
                  <span className={cn("min-w-0 flex-1 truncate", item.mono && "font-mono text-[0.8125rem]")}>{item.label}</span>
                  {item.count !== undefined ? <span className="shrink-0 text-muted-foreground/72 text-xs tabular-nums">{item.count.toLocaleString("en-US")}</span> : null}
                  {item.detail ? <span className="ui-nav-4">{item.detail}</span> : null}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
