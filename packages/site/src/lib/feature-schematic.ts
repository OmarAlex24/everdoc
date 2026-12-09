/**
 * Deterministic, dependency-free schematics of a vertical feature, drawn as static SVG by the
 * feature views (no client JavaScript), in two kinds:
 *
 * - The 16:10 card thumbnail ({@link layoutFeatureThumb}) for features without a screenshot: an
 *   app window whose address bar shows the feature's first screen, holding the blocks the feature
 *   really has, in priority order: its settings toggle, its lifecycle, its actions, its tables,
 *   its commands, and the workspaces it runs in, as many as fit.
 * - The "How it works" illustration ({@link layoutFeatureSchematic}) of a feature page: up to four
 *   layered bands, the stages present on the feature (Start → Actions → Lifecycle or Core →
 *   Storage), each a label and a flow of chips, joined by hairline connectors. `wide` puts the
 *   label beside the chips; `narrow` stacks it above them for small screens.
 *
 * Every label is a literal from the snapshot (flag labels and keys, route paths, entity, state,
 * table, and workspace names): nothing is invented, and a lifecycle is drawn as a path only when
 * the code declares where it starts. Text widths are estimated from character counts; a label
 * that would not fit its box is cut with an ellipsis (the full text in a tooltip), and chips that
 * do not fit become `+N more`, so text never overlaps. Pure function of its signals: the same
 * feature always draws byte-identical SVG.
 */
import type { FeatureFlag, FeatureFlagMaturity, StateMachine } from "@everdoc/ir";
import { commandLine, FEATURE_SURFACES, featureCommands, featureScreens, type FeatureFacts } from "./features.js";
import type { Protocol } from "./protocol.js";
import { byString } from "./utils.js";

/** What a schematic draws, all literal values from the snapshot. */
export interface SchematicSignals {
  title: string;
  /** The settings toggle a person flips to turn the feature on. */
  toggle?: { label: string; key: string; description?: string; maturity?: FeatureFlagMaturity; on: boolean };
  /** Other flags (label or key), for the Start stage. */
  flags: string[];
  /** Paths of the screens (UI routes, layouts excluded). */
  screens: string[];
  /** CLI command lines. */
  commands: string[];
  /** API surface entries (RPC, HTTP, IPC, MCP, events), by protocol then name. */
  actions: Array<{ label: string; protocol: Protocol }>;
  /**
   * The first state machine: its name, its states, and their count. `ordered` states are a path
   * along real transitions from a declared initial state; otherwise they are every state by name.
   */
  lifecycle?: { name: string; states: string[]; ordered: boolean; total: number };
  /** Short names of the workspaces implementing the feature. */
  core: string[];
  /** Database table names. */
  tables: string[];
}

/**
 * The states of a machine to draw: a path along real transitions from its first declared initial
 * state, always to the unvisited successor with the most onward transitions (ties by name). Without
 * a declared initial state there is no honest start, so every state is listed by name instead.
 */
export function lifecycleStates(machine: StateMachine, max = 6): { states: string[]; ordered: boolean; total: number } {
  const all = [...new Set([...machine.states, ...machine.transitions.flatMap((transition) => [transition.from, transition.to])])].sort(byString);
  const start = [...machine.initialStates].sort(byString).find((state) => all.includes(state));
  if (!start) return { states: all.slice(0, max), ordered: false, total: all.length };
  const out = new Map<string, Set<string>>();
  for (const transition of machine.transitions) {
    if (transition.from === transition.to) continue;
    const set = out.get(transition.from) ?? new Set<string>();
    set.add(transition.to);
    out.set(transition.from, set);
  }
  const path = [start];
  const seen = new Set(path);
  let current = start;
  while (path.length < max) {
    const next = [...(out.get(current) ?? [])].filter((state) => !seen.has(state)).sort((a, b) => (out.get(b)?.size ?? 0) - (out.get(a)?.size ?? 0) || byString(a, b))[0];
    if (!next) break;
    path.push(next);
    seen.add(next);
    current = next;
  }
  return { states: path, ordered: true, total: all.length };
}

/** Schematic signals of a feature from its resolved facts, flags, state machines, and workspace names. */
export function schematicSignals(input: { title: string; facts: FeatureFacts; flags: readonly FeatureFlag[]; machines: readonly StateMachine[]; workspaces: readonly string[] }): SchematicSignals {
  const { facts, flags } = input;
  // The toggle is the flag a person sees in settings: one with a label or a declared maturity, else a setting.
  const primary = flags.find((flag) => flag.label || flag.maturity) ?? flags.find((flag) => flag.kind === "setting");
  const machine = input.machines[0];
  const surfaceOf = new Map(FEATURE_SURFACES.flatMap((surface) => surface.kinds.map((kind) => [kind as string, surface.protocol] as const)));
  return {
    title: input.title,
    ...(primary
      ? {
          toggle: {
            label: primary.label ?? primary.key,
            key: primary.key,
            ...(primary.description ? { description: primary.description } : {}),
            ...(primary.maturity ? { maturity: primary.maturity } : {}),
            on: primary.defaultValue === true || primary.defaultValue === "true",
          },
        }
      : {}),
    flags: flags.filter((flag) => flag !== primary).map((flag) => flag.label ?? flag.key),
    screens: featureScreens(facts).map((entity) => (entity.kind === "route" ? entity.path : entity.name)),
    commands: featureCommands(facts).map(commandLine),
    actions: facts.endpoints.filter((entity) => entity.kind !== "cli-command").map((entity) => ({ label: entity.name, protocol: surfaceOf.get(entity.kind) ?? "rpc" })),
    ...(machine ? { lifecycle: { name: machine.name, ...lifecycleStates(machine) } } : {}),
    core: [...input.workspaces],
    tables: facts.tableEntities.map((entity) => entity.name),
  };
}

export type SchematicGlyph = "toggle" | "screen" | "command" | "dot" | "initial" | "state" | "box" | "table";

export interface SchematicItem {
  label: string;
  glyph: SchematicGlyph;
  protocol?: Protocol;
}

export interface SchematicStage {
  id: "start" | "actions" | "lifecycle" | "core" | "storage";
  eyebrow: string;
  title: string;
  items: SchematicItem[];
  /** Total behind `items` when it is not their count (states of a machine). */
  total?: number;
  /** Items are a sequence along real transitions: drawn joined by arrows. */
  ordered?: boolean;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** Stages of the "How it works" schematic present on a feature, at most four. */
export function schematicStages(signals: SchematicSignals): SchematicStage[] {
  const stages: SchematicStage[] = [];
  const start: SchematicItem[] = [
    ...(signals.toggle ? [{ label: signals.toggle.label, glyph: "toggle" as const }] : []),
    ...signals.flags.map((label) => ({ label, glyph: "toggle" as const })),
    ...signals.screens.map((label) => ({ label, glyph: "screen" as const })),
    ...signals.commands.map((label) => ({ label, glyph: "command" as const })),
  ];
  if (start.length > 0) stages.push({ id: "start", eyebrow: "Start", title: signals.toggle || signals.flags.length > 0 ? "Turn it on" : signals.screens.length > 0 ? "Open it" : "Run it", items: start });
  if (signals.actions.length > 0) stages.push({ id: "actions", eyebrow: "Actions", title: count(signals.actions.length, "call", "calls"), items: signals.actions.map((action) => ({ label: action.label, glyph: "dot" as const, protocol: action.protocol })) });
  const lifecycle = signals.lifecycle;
  if (lifecycle) {
    stages.push({
      id: "lifecycle",
      eyebrow: "Lifecycle",
      title: lifecycle.name,
      items: lifecycle.states.map((state, index) => ({ label: state, glyph: lifecycle.ordered && index === 0 ? ("initial" as const) : ("state" as const) })),
      total: lifecycle.total,
      ...(lifecycle.ordered ? { ordered: true } : {}),
    });
  } else if (signals.core.length > 0) {
    stages.push({ id: "core", eyebrow: "Core", title: count(signals.core.length, "workspace", "workspaces"), items: signals.core.map((label) => ({ label, glyph: "box" as const })) });
  }
  if (signals.tables.length > 0) stages.push({ id: "storage", eyebrow: "Storage", title: count(signals.tables.length, "table", "tables"), items: signals.tables.map((label) => ({ label, glyph: "table" as const })) });
  return stages.slice(0, 4);
}

/** True when a feature page has enough to draw: at least two stages, or two things in one. */
export function hasSchematic(signals: SchematicSignals): boolean {
  const stages = schematicStages(signals);
  return stages.length >= 2 || (stages[0]?.items.length ?? 0) >= 2;
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

/** Drawing primitives; the view maps each to one SVG element, and classes carry every color. */
export type SchematicShape =
  | { t: "rect"; x: number; y: number; w: number; h: number; r: number; cls: string; on?: boolean }
  | { t: "circle"; cx: number; cy: number; r: number; cls: string; protocol?: Protocol }
  | { t: "path"; d: string; cls: string }
  | { t: "text"; x: number; y: number; text: string; cls: string; size: number; w: number; anchor?: "middle" | "end"; full?: string };

export interface SchematicLayout {
  mode: "thumb" | "wide" | "narrow";
  width: number;
  height: number;
  shapes: SchematicShape[];
  /** Accessible description: what the drawing shows, in words. */
  label: string;
}

type Font = "sans" | "bold" | "mono";

/** Advance per character as a fraction of the font size: Geist Mono is exactly 0.6; Inter averages below these. */
const ADVANCE: Record<Font, number> = { sans: 0.58, bold: 0.62, mono: 0.6 };
const round = (value: number) => Math.round(value * 100) / 100;

/** Estimated rendered width of `text`. */
export const textWidth = (value: string, size: number, font: Font): number => round([...value].length * size * ADVANCE[font]);

/** Pixels a text may exceed its room by without being cut (floating-point noise, far below a glyph). */
const FIT_TOLERANCE = 0.01;

/** `value` cut to fit `max` pixels, ending in an ellipsis when cut. */
export function fitText(value: string, max: number, size: number, font: Font): string {
  const chars = [...value];
  const per = size * ADVANCE[font];
  // Room reserved for a text is its estimated width, which floating point can land a hair under:
  // a sub-pixel tolerance keeps `+36 more` whole in exactly the room reserved for it.
  if (chars.length * per <= max + FIT_TOLERANCE) return value;
  const keep = Math.max(0, Math.floor(max / per) - 1);
  return keep === 0 ? "" : `${chars.slice(0, keep).join("").trimEnd()}…`;
}

function text(x: number, y: number, value: string, max: number, size: number, font: Font, cls: string, anchor?: "middle" | "end"): SchematicShape | undefined {
  const shown = fitText(value, max, size, font);
  if (!shown) return undefined;
  return { t: "text", x: round(x), y: round(y), text: shown, cls, size, w: textWidth(shown, size, font), ...(anchor ? { anchor } : {}), ...(shown !== value ? { full: value } : {}) };
}

const push = (shapes: SchematicShape[], shape: SchematicShape | undefined) => {
  if (shape) shapes.push(shape);
};

/** A hairline connector of `length` from `x`, `y`, rightward (`h`) or downward (`v`), ending in an arrowhead (inline paths: no marker IDs to keep unique). */
function connector(shapes: SchematicShape[], x: number, y: number, length: number, dir: "h" | "v") {
  const end = round(length - 5);
  if (dir === "h") shapes.push({ t: "path", d: `M${round(x)} ${round(y)}h${end}`, cls: "fs-line" }, { t: "path", d: `M${round(x + end)} ${round(y - 3.5)}l5 3.5l-5 3.5z`, cls: "fs-arrow" });
  else shapes.push({ t: "path", d: `M${round(x)} ${round(y)}v${end}`, cls: "fs-line" }, { t: "path", d: `M${round(x - 3.5)} ${round(y + end)}l3.5 5l3.5 -5z`, cls: "fs-arrow" });
}

/** Width of each glyph, so chip text starts right after it. */
const GLYPH_W: Record<SchematicGlyph, number> = { toggle: 16, screen: 14, command: 13, dot: 8, initial: 8, state: 8, box: 10, table: 11 };

/** A small table glyph (a cylinder) whose top-left corner is at `x`, `y`. */
const cylinder = (x: number, y: number, w: number, h: number): string => {
  const ry = 2;
  return `M${round(x)} ${round(y + ry)}a${w / 2} ${ry} 0 0 1 ${w} 0v${h - 2 * ry}a${w / 2} ${ry} 0 0 1 ${-w} 0zM${round(x)} ${round(y + ry)}a${w / 2} ${ry} 0 0 0 ${w} 0`;
};

function glyph(shapes: SchematicShape[], kind: SchematicGlyph, x: number, cy: number, protocol?: Protocol) {
  switch (kind) {
    case "toggle":
      shapes.push({ t: "rect", x: round(x), y: round(cy - 4.5), w: 16, h: 9, r: 4.5, cls: "fs-sw" }, { t: "circle", cx: round(x + 4.5), cy: round(cy), r: 3, cls: "fs-knob" });
      break;
    case "screen":
      shapes.push({ t: "rect", x: round(x), y: round(cy - 5.5), w: 14, h: 11, r: 2, cls: "fs-glyph" }, { t: "path", d: `M${round(x)} ${round(cy - 2.5)}h14`, cls: "fs-glyph" });
      break;
    case "command":
      shapes.push({ t: "path", d: `M${round(x + 1)} ${round(cy - 4)}l4 4l-4 4M${round(x + 7)} ${round(cy + 4)}h6`, cls: "fs-stroke" });
      break;
    case "dot":
      shapes.push({ t: "circle", cx: round(x + 4), cy: round(cy), r: 3.5, cls: "fs-dot", ...(protocol ? { protocol } : {}) });
      break;
    case "initial":
      shapes.push({ t: "circle", cx: round(x + 4), cy: round(cy), r: 4, cls: "fs-initial" });
      break;
    case "state":
      shapes.push({ t: "circle", cx: round(x + 4), cy: round(cy), r: 3.5, cls: "fs-state-dot" });
      break;
    case "box":
      shapes.push({ t: "rect", x: round(x), y: round(cy - 5), w: 10, h: 10, r: 2.5, cls: "fs-glyph" });
      break;
    case "table":
      shapes.push({ t: "path", d: cylinder(x, cy - 6, 11, 12), cls: "fs-glyph" });
      break;
  }
}

/** Chip metrics: height, inner padding, gap after the glyph, text size, and the gaps between chips and rows. */
interface ChipStyle {
  h: number;
  pad: number;
  gap: number;
  size: number;
  between: number;
  rowGap: number;
}

const CHIP: ChipStyle = { h: 26, pad: 10, gap: 7, size: 10.5, between: 8, rowGap: 8 };
const THUMB_CHIP: ChipStyle = { h: 22, pad: 8, gap: 6, size: 10, between: 6, rowGap: 6 };

const chipWidth = (item: SchematicItem, style: ChipStyle) => style.pad + GLYPH_W[item.glyph] + style.gap + textWidth(item.label, style.size, "mono") + style.pad + 1;

/**
 * Lays chips left to right from `x0` to `x1`, wrapping onto at most `maxRows` rows from `y0`. On
 * the last row, chips that do not fit become one `+N more` note. Ordered items are joined by
 * arrows, and a row that continues a sequence starts with the arrow from the row above, so the
 * path reads across the wrap. Returns the rows used (zero when nothing fit).
 */
function flowChips(shapes: SchematicShape[], items: readonly SchematicItem[], x0: number, x1: number, y0: number, maxRows: number, style: ChipStyle, options: { ordered?: boolean; total?: number; continued?: boolean } = {}): number {
  const arrow = options.ordered ? 18 : 0;
  const total = options.total ?? items.length;
  const moreText = (n: number) => `+${n.toLocaleString("en-US")} more`;
  let row = 0;
  let x = x0;
  for (const [index, item] of items.entries()) {
    const remaining = total - index - 1;
    const lastRow = row === maxRows - 1;
    const reserve = lastRow && remaining > 0 ? textWidth(moreText(remaining), style.size, "sans") + style.between : 0;
    const lead = x > x0 ? (arrow || style.between) : index === 0 && options.continued ? arrow : 0;
    let w = chipWidth(item, style);
    if (x + lead + w > x1 - reserve) {
      if (!lastRow && x > x0) {
        row++;
        x = x0;
        const again = flowChips(shapes, items.slice(index), x0, x1, y0 + row * (style.h + style.rowGap), maxRows - row, style, { ...options, total: total - index, continued: true });
        return row + again;
      }
      // Truncate a lone chip that is wider than the whole row; otherwise stop with a `+N more` note.
      if (x === x0) w = x1 - reserve - x0 - lead;
      else {
        push(shapes, text(x + style.between, y0 + style.h / 2 + style.size * 0.36, moreText(total - index), x1 - x - style.between, style.size, "sans", "fs-text"));
        return row + 1;
      }
    }
    if (lead && arrow) connector(shapes, x === x0 ? x : x + 4, y0 + style.h / 2, x === x0 ? arrow - 2 : arrow - 6, "h");
    x += lead;
    const cy = y0 + style.h / 2;
    shapes.push({ t: "rect", x: round(x), y: round(y0), w: round(w), h: style.h, r: options.ordered ? style.h / 2 : 7, cls: item.glyph === "initial" ? "fs-chip fs-chip-1" : "fs-chip" });
    glyph(shapes, item.glyph, x + style.pad, cy, item.protocol);
    const textX = x + style.pad + GLYPH_W[item.glyph] + style.gap;
    push(shapes, text(textX, cy + style.size * 0.36, item.label, x + w - style.pad - textX, style.size, "mono", "fs-mono"));
    x += w;
  }
  // States past the drawn ones: the note follows the last chip, or starts the next row when it does not fit.
  const hidden = total - items.length;
  if (hidden > 0 && items.length > 0) {
    const note = moreText(hidden);
    const baseline = (top: number) => top + style.h / 2 + style.size * 0.36;
    if (x + style.between + textWidth(note, style.size, "sans") <= x1) push(shapes, text(x + style.between, baseline(y0), note, x1 - x, style.size, "sans", "fs-text"));
    else if (row < maxRows - 1) {
      push(shapes, text(x0, baseline(y0 + (style.h + style.rowGap)), note, x1 - x0, style.size, "sans", "fs-text"));
      return row + 2;
    }
  }
  return items.length > 0 ? row + 1 : 0;
}

/** Card illustration geometry (16:10). */
export const THUMB = { width: 400, height: 250, winX: 36, winY: 30, barH: 26, padX: 20, top: 18, gap: 12, bottom: 14 } as const;

/** The 16:10 card illustration of a feature without a screenshot. */
export function layoutFeatureThumb(signals: SchematicSignals): SchematicLayout {
  const { width, height, winX, winY, barH, padX, top, gap, bottom } = THUMB;
  const winW = width - 2 * winX;
  const shapes: SchematicShape[] = [];
  // The window rises from the bottom edge (the drawing clips it), like a cropped screenshot.
  shapes.push({ t: "rect", x: winX, y: winY, w: winW, h: height, r: 10, cls: "fs-win" });
  shapes.push({ t: "path", d: `M${winX} ${winY + barH}h${winW}`, cls: "fs-hair" });
  for (const cx of [winX + 16, winX + 27, winX + 38]) shapes.push({ t: "circle", cx, cy: winY + barH / 2, r: 3.5, cls: "fs-light" });
  const addressW = 200;
  const addressX = (width - addressW) / 2;
  shapes.push({ t: "rect", x: addressX, y: winY + 6, w: addressW, h: 14, r: 7, cls: "fs-address" });
  const screen = signals.screens[0];
  push(shapes, screen ? text(width / 2, winY + 16.5, screen, addressW - 20, 9.5, "mono", "fs-mono-s", "middle") : text(width / 2, winY + 16.5, signals.title, addressW - 20, 9.5, "sans", "fs-text-s", "middle"));

  const left = winX + padX;
  const right = winX + winW - padX;
  const inner = right - left;
  const limit = height - bottom;
  let y = winY + barH + top;
  const room = () => limit - y;
  const toggle = signals.toggle;
  if (toggle && room() >= 58) {
    shapes.push({ t: "rect", x: left, y, w: inner, h: 58, r: 9, cls: "fs-card" });
    const switchW = 34;
    const switchX = right - 14 - switchW;
    const labelMax = switchX - 12 - (left + 14);
    const chipLabel = toggle.maturity ? `${toggle.maturity[0]?.toUpperCase()}${toggle.maturity.slice(1)}` : undefined;
    const chipW = chipLabel ? textWidth(chipLabel, 9, "sans") + 12 : 0;
    const label = text(left + 14, y + 24, toggle.label, labelMax - (chipLabel ? chipW + 8 : 0), 12.5, "bold", "fs-label");
    push(shapes, label);
    if (chipLabel && label?.t === "text") {
      const chipX = left + 14 + label.w + 8;
      shapes.push({ t: "rect", x: round(chipX), y: y + 13, w: round(chipW), h: 15, r: 4, cls: `fs-mat fs-mat-${toggle.maturity}` });
      push(shapes, text(chipX + chipW / 2, y + 23.5, chipLabel, chipW, 9, "sans", `fs-mat-t fs-mat-t-${toggle.maturity}`, "middle"));
    }
    push(shapes, text(left + 14, y + 42, toggle.description ?? toggle.key, labelMax, toggle.description ? 10 : 9.5, toggle.description ? "sans" : "mono", toggle.description ? "fs-text" : "fs-mono-s"));
    shapes.push({ t: "rect", x: switchX, y: y + 20, w: switchW, h: 18, r: 9, cls: "fs-sw", on: toggle.on });
    shapes.push({ t: "circle", cx: toggle.on ? switchX + switchW - 9 : switchX + 9, cy: y + 29, r: 7, cls: "fs-knob" });
    y += 58 + gap;
  }
  const rowsFor = (maxRows: number) => Math.min(maxRows, Math.floor((room() + THUMB_CHIP.rowGap) / (THUMB_CHIP.h + THUMB_CHIP.rowGap)));
  const blocks: Array<{ items: SchematicItem[]; rows: number; ordered?: boolean; total?: number }> = [];
  const lifecycle = signals.lifecycle;
  if (lifecycle && lifecycle.states.length > 0) blocks.push({ items: lifecycle.states.map((state, index) => ({ label: state, glyph: lifecycle.ordered && index === 0 ? "initial" : "state" })), rows: 1, ordered: lifecycle.ordered, total: lifecycle.total });
  if (signals.actions.length > 0) blocks.push({ items: signals.actions.map((action) => ({ label: action.label, glyph: "dot", protocol: action.protocol })), rows: 2 });
  if (signals.tables.length > 0) blocks.push({ items: signals.tables.map((label) => ({ label, glyph: "table" })), rows: 1 });
  if (signals.commands.length > 0) blocks.push({ items: signals.commands.map((label) => ({ label, glyph: "command" })), rows: 1 });
  if (signals.core.length > 0) blocks.push({ items: signals.core.map((label) => ({ label, glyph: "box" })), rows: 1 });
  for (const block of blocks) {
    const rows = rowsFor(block.rows);
    if (rows < 1) break;
    const used = flowChips(shapes, block.items, left, right, y, rows, THUMB_CHIP, { ...(block.ordered ? { ordered: true } : {}), ...(block.total !== undefined ? { total: block.total } : {}) });
    y += used * (THUMB_CHIP.h + THUMB_CHIP.rowGap) - THUMB_CHIP.rowGap + gap;
  }
  return { mode: "thumb", width, height, shapes, label: schematicLabel(signals) };
}

/** Band geometry of the "How it works" schematic, per mode. */
export const BANDS = {
  wide: { width: 600, label: 150, rows: 2, gap: 24 },
  narrow: { width: 340, label: 0, rows: 3, gap: 22 },
  padX: 16,
  padY: 14,
  head: 40,
} as const;

/** The "How it works" schematic: the feature's stages as layered bands, top to bottom, joined by connectors. */
export function layoutFeatureSchematic(signals: SchematicSignals, mode: "wide" | "narrow" = "wide"): SchematicLayout {
  const stages = schematicStages(signals);
  const geometry = BANDS[mode];
  const { padX, padY, head } = BANDS;
  const width = geometry.width;
  const shapes: SchematicShape[] = [];
  let y = 1;
  for (const [index, stage] of stages.entries()) {
    // Draw the chips first (into a scratch list) to learn how many rows the band needs.
    const chips: SchematicShape[] = [];
    const chipX = mode === "wide" ? padX + geometry.label : padX;
    const chipY = mode === "wide" ? y + padY : y + padY + head;
    const rows = Math.max(1, flowChips(chips, stage.items, chipX, width - padX, chipY, geometry.rows, CHIP, { ...(stage.ordered ? { ordered: true } : {}), ...(stage.total !== undefined ? { total: stage.total } : {}) }));
    const chipsH = rows * CHIP.h + (rows - 1) * CHIP.rowGap;
    const h = mode === "wide" ? 2 * padY + Math.max(36, chipsH) : padY + head + chipsH + padY;
    shapes.push({ t: "rect", x: 1, y: round(y), w: width - 2, h: round(h), r: 12, cls: "fs-card" });
    shapes.push({ t: "circle", cx: padX + 3.5, cy: round(y + padY + 6), r: 3.5, cls: `fs-stage fs-stage-${stage.id}` });
    const labelMax = mode === "wide" ? geometry.label - 16 : width - 2 * padX;
    push(shapes, text(padX + 13, y + padY + 9.5, stage.eyebrow, labelMax - 13, 10.5, "sans", "fs-eyebrow"));
    push(shapes, text(padX, y + padY + 28, stage.title, labelMax, 13, "bold", "fs-title"));
    if (mode === "wide") shapes.push({ t: "path", d: `M${padX + geometry.label - 14} ${round(y + padY)}v${round(h - 2 * padY)}`, cls: "fs-hair" });
    shapes.push(...chips);
    y += h;
    if (index < stages.length - 1) {
      connector(shapes, padX + 3.5, y + 4, geometry.gap - 8, "v");
      y += geometry.gap;
    }
  }
  return { mode, width, height: Math.ceil(y + 1), shapes, label: schematicLabel(signals) };
}

/** One sentence naming what the schematic shows. */
export function schematicLabel(signals: SchematicSignals): string {
  const stages = schematicStages(signals);
  if (stages.length === 0) return `${signals.title}: no screens, actions, or tables to draw.`;
  return `${signals.title}: ${stages.map((stage) => `${stage.eyebrow.toLowerCase()} (${stage.items.slice(0, 3).map((item) => item.label).join(", ")}${(stage.total ?? stage.items.length) > 3 ? ", …" : ""})`).join(", then ")}.`;
}

/** Bounding box of a text shape (baseline at `y`, ascent about 0.75em, descent 0.25em). */
export function textBox(shape: Extract<SchematicShape, { t: "text" }>): { left: number; right: number; top: number; bottom: number } {
  const left = shape.anchor === "middle" ? shape.x - shape.w / 2 : shape.anchor === "end" ? shape.x - shape.w : shape.x;
  return { left, right: left + shape.w, top: shape.y - shape.size * 0.75, bottom: shape.y + shape.size * 0.25 };
}
