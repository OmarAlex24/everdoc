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

/** Docs sidebar navigation, in the coss docs sidebar style. Rendered statically and inside the mobile sheet. */
export default function SidebarNav({ groups, className }: { groups: NavGroup[]; className?: string }) {
  return (
    <nav aria-label="Site" className={cn("flex flex-col gap-2", className)}>
      {groups.map((group) => (
        <div key={group.title} className="relative flex w-full min-w-0 flex-col gap-1 p-2">
          <div className="flex h-8 shrink-0 items-center px-2 font-medium text-foreground text-xs">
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
                    "flex h-8 w-full items-center gap-2 overflow-hidden rounded-lg ps-3.5 pe-2 text-sidebar-foreground outline-hidden transition-colors hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    item.active && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                  )}
                >
                  <span className={cn("min-w-0 flex-1 truncate", item.mono && "font-mono text-[0.8125rem]")}>{item.label}</span>
                  {item.count !== undefined ? <span className="shrink-0 text-muted-foreground/72 text-xs tabular-nums">{item.count.toLocaleString("en-US")}</span> : null}
                  {item.detail ? <span className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground/72">{item.detail}</span> : null}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
