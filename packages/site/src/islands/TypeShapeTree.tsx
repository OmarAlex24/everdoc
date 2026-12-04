import type { Field, TypeShape } from "@groundtruth/ir";
import type { ReactNode } from "react";
import { unionDiscriminant } from "../lib/shape.js";

export interface TypeShapeTreeProps {
  shape: TypeShape;
  /** Ref target → schema page URL. */
  links?: Record<string, string>;
  /** Ref target → definition, expanded inline once. */
  defs?: Record<string, TypeShape>;
  /** Nesting levels open by default. */
  open?: number;
}

interface Ctx {
  links: Record<string, string>;
  defs: Record<string, TypeShape>;
  open: number;
}

const MAX_MEMBERS = 60;

function isInline(shape: TypeShape): boolean {
  switch (shape.kind) {
    case "primitive":
    case "literal":
    case "ref":
    case "opaque":
      return true;
    case "array":
      return isInline(shape.element);
    case "union":
      return shape.members.length <= 6 && shape.members.every((member) => member.kind === "literal" || member.kind === "primitive" || member.kind === "ref");
    case "record":
      return isInline(shape.key) && isInline(shape.value);
    case "tuple":
      return shape.elements.length <= 4 && shape.elements.every(isInline);
    case "object":
      return shape.fields.length === 0 && !shape.additional;
    default:
      return false;
  }
}

function Punct({ children }: { children: ReactNode }) {
  return <span className="ts-punct">{children}</span>;
}

function Inline({ shape, ctx }: { shape: TypeShape; ctx: Ctx }): ReactNode {
  switch (shape.kind) {
    case "primitive":
      return <span className="ts-prim">{shape.name}</span>;
    case "literal":
      return <span className="ts-lit">{JSON.stringify(shape.value)}</span>;
    case "ref": {
      const href = shape.target ? ctx.links[shape.target] : undefined;
      return href ? (
        <a className="ts-ref" href={href}>
          {shape.name}
        </a>
      ) : (
        <span className="ts-ref">{shape.name}</span>
      );
    }
    case "opaque":
      return (
        <span className="ts-opt" title={shape.text}>
          {shape.text.length > 60 ? `${shape.text.slice(0, 59)}…` : shape.text}
        </span>
      );
    case "array":
      return (
        <>
          <Inline shape={shape.element} ctx={ctx} />
          <Punct>[]</Punct>
        </>
      );
    case "union":
      return shape.members.map((member, index) => (
        <span key={index}>
          {index > 0 ? <Punct> | </Punct> : null}
          <Inline shape={member} ctx={ctx} />
        </span>
      ));
    case "record":
      return (
        <>
          <span className="ts-prim">Record</span>
          <Punct>{"<"}</Punct>
          <Inline shape={shape.key} ctx={ctx} />
          <Punct>, </Punct>
          <Inline shape={shape.value} ctx={ctx} />
          <Punct>{">"}</Punct>
        </>
      );
    case "tuple":
      return (
        <>
          <Punct>[</Punct>
          {shape.elements.map((element, index) => (
            <span key={index}>
              {index > 0 ? <Punct>, </Punct> : null}
              <Inline shape={element} ctx={ctx} />
            </span>
          ))}
          <Punct>]</Punct>
        </>
      );
    case "object":
      return <Punct>{"{}"}</Punct>;
    default:
      return <span className="ts-opt">…</span>;
  }
}

function summary(shape: TypeShape): ReactNode {
  switch (shape.kind) {
    case "object":
      return (
        <>
          <Punct>{"{"}</Punct>
          <span className="ts-note">
            {shape.fields.length} field{shape.fields.length === 1 ? "" : "s"}
            {shape.additional ? " + index signature" : ""}
          </span>
          <Punct>{" }"}</Punct>
        </>
      );
    case "union": {
      const discriminant = unionDiscriminant(shape.members);
      return (
        <>
          <span className="ts-tag">union</span>
          <span className="ts-note">
            {shape.members.length} members{discriminant ? <> · discriminated by <code>{discriminant}</code></> : null}
          </span>
        </>
      );
    }
    case "intersection":
      return (
        <>
          <span className="ts-tag">intersection</span>
          <span className="ts-note">{shape.members.length} parts</span>
        </>
      );
    case "array":
      return (
        <>
          <span className="ts-tag">array</span>
          <span className="ts-note">of</span>
        </>
      );
    case "tuple":
      return (
        <>
          <span className="ts-tag">tuple</span>
          <span className="ts-note">{shape.elements.length} elements</span>
        </>
      );
    case "record":
      return <span className="ts-tag">record</span>;
    default:
      return null;
  }
}

/** Large unions start collapsed even at the top level. */
function startsOpen(shape: TypeShape, depth: number, ctx: Ctx): boolean {
  if (depth >= ctx.open) return false;
  return !((shape.kind === "union" || shape.kind === "intersection") && shape.members.length > 16);
}

function Block({ shape, ctx, depth, expanded, lead }: { shape: TypeShape; ctx: Ctx; depth: number; expanded: Set<string>; lead?: ReactNode }): ReactNode {
  if (shape.kind === "ref" && shape.target && ctx.defs[shape.target] && !expanded.has(shape.target)) {
    const next = new Set(expanded).add(shape.target);
    const def = ctx.defs[shape.target] as TypeShape;
    if (isInline(def)) {
      return (
        <>
          {lead}
          <Inline shape={shape} ctx={ctx} />
          <Punct> = </Punct>
          <Inline shape={def} ctx={ctx} />
        </>
      );
    }
    return (
      <details open={startsOpen(def, depth, ctx)}>
        <summary>
          <span className="caret">›</span>
          {lead}
          <Inline shape={shape} ctx={ctx} />
          <Punct> = </Punct>
          {summary(def)}
        </summary>
        <div className="ts-children">
          <Children shape={def} ctx={ctx} depth={depth + 1} expanded={next} />
        </div>
      </details>
    );
  }
  if (isInline(shape))
    return (
      <>
        {lead}
        <Inline shape={shape} ctx={ctx} />
      </>
    );
  return (
    <details open={startsOpen(shape, depth, ctx)}>
      <summary>
        <span className="caret">›</span>
        {lead}
        {summary(shape)}
      </summary>
      <div className="ts-children">
        <Children shape={shape} ctx={ctx} depth={depth + 1} expanded={expanded} />
      </div>
    </details>
  );
}

function FieldRow({ field, ctx, depth, expanded }: { field: Field; ctx: Ctx; depth: number; expanded: Set<string> }) {
  const inline = isInline(field.type) && !(field.type.kind === "ref" && field.type.target && ctx.defs[field.type.target] && !expanded.has(field.type.target));
  const label = (
    <>
      <span className="ts-key">{field.name}</span>
      <span className="ts-opt">{field.optional ? "?" : ""}</span>
      <Punct>: </Punct>
    </>
  );
  const notes = (
    <>
      {field.default !== undefined ? <span className="ts-note">= {field.default}</span> : null}
      {field.deprecated ? <span className="ts-tag">deprecated</span> : null}
      {field.description ? <span className="ts-note">{field.description.length > 120 ? `${field.description.slice(0, 119)}…` : field.description}</span> : null}
    </>
  );
  if (inline) {
    return (
      <div className="ts-row">
        {label}
        <Inline shape={field.type} ctx={ctx} />
        {notes}
      </div>
    );
  }
  return (
    <div className="ts-field">
      <details open={startsOpen(field.type, depth, ctx)}>
        <summary>
          <span className="caret">›</span>
          {label}
          {field.type.kind === "ref" ? (
            <>
              <Inline shape={field.type} ctx={ctx} />
              {field.type.target && ctx.defs[field.type.target] ? <span className="ts-note">expand</span> : null}
            </>
          ) : (
            summary(field.type)
          )}
          {notes}
        </summary>
        <div className="ts-children">
          {field.type.kind === "ref" && field.type.target && ctx.defs[field.type.target] ? (
            <Children shape={ctx.defs[field.type.target] as TypeShape} ctx={ctx} depth={depth + 1} expanded={new Set(expanded).add(field.type.target)} />
          ) : (
            <Children shape={field.type} ctx={ctx} depth={depth + 1} expanded={expanded} />
          )}
        </div>
      </details>
    </div>
  );
}

function Children({ shape, ctx, depth, expanded }: { shape: TypeShape; ctx: Ctx; depth: number; expanded: Set<string> }): ReactNode {
  switch (shape.kind) {
    case "object":
      return (
        <>
          {shape.fields.map((field) => (
            <FieldRow key={field.name} field={field} ctx={ctx} depth={depth} expanded={expanded} />
          ))}
          {shape.additional ? (
            <div className="ts-row">
              <Punct>[key: string]: </Punct>
              <Block shape={shape.additional} ctx={ctx} depth={depth} expanded={expanded} />
            </div>
          ) : null}
          {shape.fields.length === 0 && !shape.additional ? <span className="ts-note">no fields</span> : null}
        </>
      );
    case "union":
    case "intersection": {
      const discriminant = shape.kind === "union" ? unionDiscriminant(shape.members) : undefined;
      return (
        <>
          {shape.members.slice(0, MAX_MEMBERS).map((member, index) => {
            const tag = discriminant && member.kind === "object" ? member.fields.find((field) => field.name === discriminant)?.type : undefined;
            return (
              <div key={index} className="ts-member">
                <Block
                  shape={member}
                  ctx={ctx}
                  depth={depth}
                  expanded={expanded}
                  lead={
                    <>
                      <Punct>{shape.kind === "union" ? "| " : "& "}</Punct>
                      {tag?.kind === "literal" ? <span className="ts-lit ts-disc">{JSON.stringify(tag.value)}</span> : null}
                    </>
                  }
                />
              </div>
            );
          })}
          {shape.members.length > MAX_MEMBERS ? <span className="ts-note">…{shape.members.length - MAX_MEMBERS} more members</span> : null}
        </>
      );
    }
    case "array":
      return <Block shape={shape.element} ctx={ctx} depth={depth} expanded={expanded} />;
    case "tuple":
      return shape.elements.map((element, index) => (
        <div key={index} className="ts-row">
          <Punct>{index}: </Punct>
          <Block shape={element} ctx={ctx} depth={depth} expanded={expanded} />
        </div>
      ));
    case "record":
      return (
        <>
          <div className="ts-row">
            <Punct>key: </Punct>
            <Block shape={shape.key} ctx={ctx} depth={depth} expanded={expanded} />
          </div>
          <div className="ts-row">
            <Punct>value: </Punct>
            <Block shape={shape.value} ctx={ctx} depth={depth} expanded={expanded} />
          </div>
        </>
      );
    default:
      return <Inline shape={shape} ctx={ctx} />;
  }
}

/** Collapsible, syntax-colored structural tree of a {@link TypeShape}; refs link to their schema anchors. */
export default function TypeShapeTree({ shape, links = {}, defs = {}, open = 1 }: TypeShapeTreeProps) {
  const ctx: Ctx = { links, defs, open };
  return (
    <div className="ts-tree">
      <Block shape={shape} ctx={ctx} depth={0} expanded={new Set()} />
    </div>
  );
}
