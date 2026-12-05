import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "../components/ui/accordion.js";
import { Ticks } from "../components/site.js";
import { Badge } from "../components/ui/badge.js";

export interface ReleaseNote {
  title: string;
  headline: string;
  sections: Array<{
    title: string;
    total: number;
    items: Array<{ text: string; breaking: boolean; prs: Array<{ number: number; href: string }>; commit?: { sha: string; href: string } }>;
  }>;
}

/** Release notes by subsystem in a coss Accordion; the first three open. */
export default function ReleaseNotes({ notes }: { notes: ReleaseNote[] }) {
  return (
    <Accordion multiple defaultValue={notes.slice(0, 3).map((note) => note.title)} className="rounded-xl border bg-background px-4 shadow-xs/5">
      {notes.map((note) => (
        <AccordionItem key={note.title} value={note.title}>
          <AccordionTrigger className="min-w-0 gap-3">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left sm:flex-row sm:items-baseline sm:gap-3">
              <span className="shrink-0 font-mono font-semibold text-[0.8125rem]">{note.title}</span>
              <span className="truncate font-normal text-muted-foreground text-xs">{note.headline}</span>
            </span>
          </AccordionTrigger>
          <AccordionPanel>
            <div className="flex flex-col gap-4 pb-1">
              {note.sections.map((section) => (
                <section key={section.title} className="flex flex-col gap-1.5">
                  <h4 className="flex items-center gap-2 font-medium text-xs">
                    {section.title}
                    <Badge variant="secondary" size="sm">
                      {section.total}
                    </Badge>
                  </h4>
                  <ul className="flex flex-col gap-1 text-sm">
                    {section.items.map((item, index) => (
                      <li key={`${item.text}-${index}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                        {item.breaking ? (
                          <Badge variant="error" size="sm" className="font-mono">
                            !
                          </Badge>
                        ) : (
                          <span aria-hidden="true" className="text-muted-foreground/48">
                            •
                          </span>
                        )}
                        <span className="min-w-0 text-foreground/88"><Ticks text={item.text} /></span>
                        {item.prs.map((pr) => (
                          <a key={pr.number} href={pr.href} target="_blank" rel="noopener" className="font-mono text-muted-foreground text-xs hover:text-foreground">
                            #{pr.number}
                          </a>
                        ))}
                        {item.prs.length === 0 && item.commit ? (
                          <a href={item.commit.href} target="_blank" rel="noopener" className="font-mono text-muted-foreground text-xs hover:text-foreground">
                            {item.commit.sha.slice(0, 7)}
                          </a>
                        ) : null}
                      </li>
                    ))}
                    {section.total > section.items.length ? <li className="text-muted-foreground text-xs">+{section.total - section.items.length} more in the Markdown version</li> : null}
                  </ul>
                </section>
              ))}
            </div>
          </AccordionPanel>
        </AccordionItem>
      ))}
    </Accordion>
  );
}
