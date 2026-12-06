/** Server-rendered findings page: tier counts, verified findings as cards, and the collapsed convention and hygiene notes. */
import type { RuleEvidence } from "@everdoc/ir";
import { slug } from "@everdoc/llms";
import { StatGrid, Ticks } from "../components/site.js";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty.js";
import type { ChannelContext } from "../lib/context.js";
import { commitUrl } from "../lib/diff.js";
import { BASIS_LABELS, TIER_LABELS, sourceLabel, type FindingGroup, type FindingsModel } from "../lib/findings.js";

/** Cards rendered per section; `findings.md` lists the rest (keeps the page under its 80 KB HTML budget). */
export const MAX_PRIMARY_CARDS = 12;
export const MAX_SECONDARY_CARDS = 6;
const MAX_SITES = 3;
const MAX_EVIDENCE = 3;
const MAX_SAMPLES = 2;

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/** A `path:line` permalink (plain text when the repository has no browsable URL). */
export function Src({ ctx, path, line }: { ctx: ChannelContext; path: string; line?: number | undefined }) {
  const href = ctx.permalink(line ? { path, line } : { path });
  const label = sourceLabel(line ? { path, line } : { path });
  return href ? (
    <a className="fd-src" href={href} target="_blank" rel="noopener">
      {label}
    </a>
  ) : (
    <span className="fd-src">{label}</span>
  );
}

function Evidence({ ctx, item }: { ctx: ChannelContext; item: RuleEvidence }) {
  const entityHref = ctx.entityHref(item.entity);
  const sha = item.commit?.sha;
  return (
    <li>
      <span>
        <Ticks text={item.text} />
      </span>
      {item.path ? <Src ctx={ctx} path={item.path} line={item.line} /> : null}
      {item.entity && entityHref ? (
        <a className="fd-src" href={entityHref}>
          {ctx.entities.get(item.entity)?.name ?? item.entity}
        </a>
      ) : null}
      {!item.path && !item.entity && item.workspace ? <span className="fd-src">{ctx.shortName(item.workspace) ?? item.workspace}</span> : null}
      {sha ? (
        <a className="fd-src" href={commitUrl(ctx.repoUrl, sha)} title={item.commit?.subject}>
          {sha.slice(0, 7)}
          {item.commit?.pr ? ` #${item.commit.pr}` : ""}
        </a>
      ) : null}
    </li>
  );
}

/** One finding (or one root cause reached from several call sites) as a card: claim, evidence trail, fix. */
export function FindingCard({ ctx, group }: { ctx: ChannelContext; group: FindingGroup }) {
  const { lead, members } = group;
  const others = members.slice(1);
  const history = lead.history;
  const peers = lead.peers;
  const docs = lead.docs ? (/^https?:\/\//.test(lead.docs) ? lead.docs : ctx.permalink({ path: lead.docs })) : undefined;
  return (
    <article className="fd-card" data-tier={lead.tier} id={`f-${slug(lead.id)}`}>
      <div className="fd-head">
        <span className="fd-tier">
          {TIER_LABELS[lead.tier]}
        </span>
        <span className="fd-basis" data-basis={lead.basis}>
          {BASIS_LABELS[lead.basis]}
        </span>
        {history?.hotspot ? (
          <span className="fd-hot">
            Hotspot{history.fixes > 0 ? ` · ${plural(history.fixes, "fix", "fixes")}` : ""}
          </span>
        ) : null}
        <code className="fd-check">{lead.check}</code>
      </div>
      <div>
        <h3 className="fd-title">
          <Ticks text={lead.title} />
        </h3>
        <p className="fd-why">
          <Ticks text={lead.why} />
        </p>
      </div>
      <div className="fd-body">
        <ol className="fd-trail">
          <li data-at="">
            <span>{others.length > 0 ? `Reached from ${plural(members.length, "call site")}` : "Found at"}</span>
            {members.slice(0, MAX_SITES).map((member) => (
              <Src key={member.id} ctx={ctx} path={member.location.path} line={member.location.line} />
            ))}
            {members.length > MAX_SITES ? <span>+{members.length - MAX_SITES} more</span> : null}
          </li>
          {lead.evidence.slice(0, MAX_EVIDENCE).map((item, index) => (
            <Evidence key={index} ctx={ctx} item={item} />
          ))}
          {lead.evidence.length > MAX_EVIDENCE ? <li>+{lead.evidence.length - MAX_EVIDENCE} more in findings.md</li> : null}
        </ol>
        <div className="fd-fix">
          <p>
            <Ticks text={lead.fix} />
          </p>
          {docs ? (
            <a className="fd-src" href={docs} target="_blank" rel="noopener">
              Read the docs<i className="ico ico-ext size-3" />
            </a>
          ) : null}
        </div>
      </div>
      {peers && peers.total > 0 ? (
        <div className="fd-peers">
          <span className="fd-bar" aria-hidden="true">
            <span style={{ width: `${Math.round((peers.comply / peers.total) * 100)}%` }} />
          </span>
          <span>
            <strong>
              {peers.comply}/{peers.total}
            </strong>{" "}
            peers comply{peers.samples.length > 0 ? ", such as" : ""}
          </span>
          {peers.samples.slice(0, MAX_SAMPLES).map((sample) => (
            <Src key={sourceLabel(sample)} ctx={ctx} path={sample.path} line={sample.line} />
          ))}
        </div>
      ) : null}
    </article>
  );
}

function Cards({ ctx, groups, limit }: { ctx: ChannelContext; groups: readonly FindingGroup[]; limit: number }) {
  const hidden = groups.length - limit;
  return (
    <div className="fd-list">
      {groups.slice(0, limit).map((group) => (
        <FindingCard key={group.key} ctx={ctx} group={group} />
      ))}
      {hidden > 0 ? (
        <p className="fd-note">
          {plural(hidden, "more finding")} in <a href={ctx.url("findings.md")}>findings.md</a>
        </p>
      ) : null}
    </div>
  );
}

/** The findings page body below the header. */
export function FindingsBody({ ctx, model }: { ctx: ChannelContext; model: FindingsModel }) {
  if (!model.present) {
    return (
      <Empty className="py-16">
        <EmptyHeader>
          <EmptyTitle>Findings were not computed for this snapshot</EmptyTitle>
          <EmptyDescription>Re-extract this channel with the current Everdoc to run the checks.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  const { counts, primary, secondary } = model;
  const more = counts.conventionRisks + counts.hygiene;
  return (
    <>
      <div id="summary" className="flex scroll-m-20 flex-col gap-3">
        <StatGrid
          columns="sm:grid-cols-4"
          items={[
            { label: "Defects", value: counts.defects, ...(counts.defects > 0 ? { tone: "error" as const } : {}) },
            { label: "Proven risks", value: counts.provenRisks, ...(counts.provenRisks > 0 ? { tone: "warning" as const } : {}) },
            { label: "Convention risks", value: counts.conventionRisks },
            { label: "Hygiene", value: counts.hygiene },
          ]}
        />
        <p className="fd-note">
          <strong>No LLM in the loop</strong> · proven cross-boundary checks &amp; workspace norms. <span className="fd-basis" data-basis="proven">Proven</span> both sides were read from source. <span className="fd-basis" data-basis="convention">Convention</span> the code departs from what its peers do.
        </p>
      </div>
      <section className="flex flex-col gap-4">
        <h2 id="verified" className="ui-site-8">
          Defects and proven risks
        </h2>
        {primary.length > 0 ? (
          <Cards ctx={ctx} groups={primary} limit={MAX_PRIMARY_CARDS} />
        ) : (
          <Empty className="rounded-xl border border-dashed py-12 md:py-12">
            <EmptyHeader>
              <EmptyTitle>No verified defects or proven risks in this snapshot</EmptyTitle>
              <EmptyDescription>{more > 0 ? `${plural(more, "convention or hygiene note", "convention and hygiene notes")} are listed below.` : `Every check passed on ${ctx.snapshot.meta.commit.slice(0, 7)}.`}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </section>
      {secondary.length > 0 ? (
        <details id="more" className="fd-more scroll-m-20">
          <summary>
            Convention risks and hygiene <span>{more.toLocaleString("en-US")}</span>
          </summary>
          <Cards ctx={ctx} groups={secondary} limit={MAX_SECONDARY_CARDS} />
        </details>
      ) : null}
    </>
  );
}
