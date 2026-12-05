import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { hashContent, VISUAL_THEMES, type Diagnostic, type Id, type RefEntity, type VisualFlow, type VisualFlowStep, type VisualImage, type VisualTheme } from "@everdoc/ir";
import type { VisualFlowConfig } from "@everdoc/sdk";
import { readDiscoveredManifest, type DiscoveredManifest } from "./discover.js";
import { git, readBlobs } from "./git.js";

/** `<workDir>/captures/manifest.json`: screenshots written by `everdoc capture`. */
export const CAPTURE_MANIFEST = "manifest.json";
/** Captures recorded without `--channel` apply to every channel that has none of its own. */
export const ANY_CHANNEL = "*";

export interface CaptureManifest {
  version: 1;
  /** flow ID → channel (or `*`) → step ID → theme → image path relative to the work directory. */
  flows: Record<string, Record<string, Record<string, Partial<Record<VisualTheme, string>>>>>;
}

/** Directory holding a channel's ingested visual assets. */
export function visualsDir(workDir: string, channel: string): string {
  return join(workDir, "visuals", channel);
}

export function readCaptureManifest(workDir: string): CaptureManifest {
  const path = join(workDir, "captures", CAPTURE_MANIFEST);
  if (!existsSync(path)) return { version: 1, flows: {} };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as CaptureManifest;
  return parsed && parsed.version === 1 && typeof parsed.flows === "object" ? parsed : { version: 1, flows: {} };
}

export interface IngestVisualsOptions {
  flows: readonly VisualFlowConfig[];
  channel: string;
  commit: string;
  /** Git repository of the channel, for images committed to the analyzed repository. */
  repoDir: string;
  /** Directory relative image paths resolve against when they are not in the repository (the config's directory). */
  configDir: string;
  workDir: string;
  entities: readonly RefEntity[];
  report(diagnostic: Diagnostic): void;
}

const MIME_EXT: Record<string, string> = { ".png": "png", ".webp": "webp", ".jpg": "jpg", ".jpeg": "jpg" };

/**
 * Copies every configured screenshot into `<workDir>/visuals/<channel>/<flowId>/` under a
 * content-hashed name and returns the snapshot's `visualFlows`. Static images are read from the
 * channel's commit when committed to the repository (so each channel shows its own screens), else
 * from `configDir`; captured flows read `everdoc capture`'s manifest. Missing images and unknown linked
 * entities become diagnostics, never failures.
 */
export async function ingestVisualFlows(options: IngestVisualsOptions): Promise<VisualFlow[]> {
  const outDir = visualsDir(options.workDir, options.channel);
  rmSync(outDir, { recursive: true, force: true });
  if (options.flows.length === 0) return [];
  const manifest = readCaptureManifest(options.workDir);
  const entityIds = new Set(options.entities.map((entity) => entity.id));
  const routes = new Map<string, Id>();
  for (const entity of options.entities) if (entity.kind === "route") routes.set(entity.path, entity.id);
  const byName = new Map<string, Id[]>();
  for (const entity of options.entities) byName.set(entity.name, [...(byName.get(entity.name) ?? []), entity.id]);
  const resolveEntity = (value: string | undefined, where: string): Id | undefined => {
    if (value === undefined) return undefined;
    if (entityIds.has(value)) return value;
    const route = routes.get(value);
    if (route) return route;
    const named = byName.get(value);
    if (named?.length === 1) return named[0];
    options.report({ code: "visual/unknown-entity", severity: "warning", message: `${where}: linkedEntity "${value}" is not an entity ID, unique entity name, or UI route path in this snapshot` });
    return undefined;
  };

  // `discover` flows expand into the walkthroughs `everdoc capture` recorded in discovered.json.
  const configured = new Set(options.flows.filter((flow) => !flow.discover).map((flow) => flow.id));
  const flows: Array<VisualFlowConfig & { discovered?: true }> = [];
  for (const flow of options.flows) {
    if (!flow.discover) {
      flows.push(flow);
      continue;
    }
    const found = discoveredFor(flow, options);
    if (!found) {
      options.report({ code: "visual/not-captured", severity: "info", message: `Visual flow "${flow.id}" has no discovered screens yet; run \`everdoc capture\`` });
      continue;
    }
    for (const generated of found.manifest.flows) {
      if (configured.has(generated.id) || flows.some((candidate) => candidate.id === generated.id)) {
        options.report({ code: "visual/duplicate-flow", severity: "warning", message: `Visual flow "${flow.id}": discovered walkthrough "${generated.id}" has the ID of another walkthrough; skipped` });
        continue;
      }
      const dir = join(found.dir, generated.id);
      flows.push({
        id: generated.id,
        title: generated.title,
        ...(generated.description ? { description: generated.description } : {}),
        discovered: true,
        // Read like a committed capture: `<dir>/<walkthrough>/<step>.<theme>.<ext>`.
        capture: { readyUrl: flow.discover.readyUrl, dir, steps: generated.steps.map((step) => ({ id: step.id, title: step.title, ...(step.caption ? { caption: step.caption } : {}), route: step.route, ...(step.linkedEntity ? { linkedEntity: step.linkedEntity } : {}) })) },
      });
    }
  }

  const out: VisualFlow[] = [];
  for (const flow of flows) {
    const steps: VisualFlowStep[] = [];
    const captured = flow.capture ? (flow.discovered ? capturedInDir(flow.capture.dir as string, "", flow.capture.steps) : flow.capture.dir !== undefined ? capturedInDir(resolve(options.configDir, flow.capture.dir), options.channel, flow.capture.steps) : manifestCaptures(manifest, flow.id, options.channel, options.workDir)) : undefined;
    if (flow.capture && !captured) {
      options.report({ code: "visual/not-captured", severity: "info", message: `Visual flow "${flow.id}" has no screenshots yet; run \`everdoc capture\`` });
      continue;
    }
    const configured = flow.capture
      ? flow.capture.steps.map((step) => ({ step, sources: Object.fromEntries(Object.entries(captured?.[step.id] ?? {}).map(([theme, path]) => [theme, { path, repo: false }])) as Partial<Record<VisualTheme, { path: string; repo: boolean }>> }))
      : (flow.steps ?? []).map((step) => ({ step, sources: staticSources(step.image) }));
    for (const { step, sources } of configured) {
      const where = `visualFlows.${flow.id}.${step.id}`;
      const images: Partial<Record<VisualTheme, VisualImage>> = {};
      for (const theme of VISUAL_THEMES) {
        const source = sources[theme];
        if (!source) continue;
        const bytes = await readImage(options, source.path, source.repo);
        if (!bytes) {
          options.report({ code: "visual/missing-image", severity: "warning", message: `${where}: image "${source.path}" not found${source.repo ? " in the repository or next to the config" : ""}` });
          continue;
        }
        const ext = MIME_EXT[extname(source.path).toLowerCase()] ?? "png";
        const hash = hashContent(bytes);
        const file = `${step.id}.${theme}.${hash.slice(0, 12)}.${ext}`;
        mkdirSync(join(outDir, flow.id), { recursive: true });
        writeFileSync(join(outDir, flow.id, file), bytes);
        const size = imageSize(bytes);
        images[theme] = { path: `${flow.id}/${file}`, hash, ...(size ? size : {}) };
      }
      if (Object.keys(images).length === 0) continue;
      const linkedEntity = resolveEntity(step.linkedEntity, where);
      steps.push({
        id: step.id,
        title: step.title,
        ...(step.caption ? { caption: step.caption } : {}),
        ...(step.route ? { route: step.route } : {}),
        ...(linkedEntity ? { linkedEntity } : {}),
        images,
      });
    }
    if (steps.length === 0) continue;
    out.push({ id: flow.id, title: flow.title, ...(flow.description ? { description: flow.description } : {}), source: flow.discovered ? "discover" : flow.capture ? "capture" : "static", steps });
  }
  return out;
}

/**
 * Where `everdoc capture` wrote a `discover` flow: `<dir>/<channel>/` or `<dir>/` (committed), else
 * `<workDir>/captures/<channel>/<flow>/` or `<workDir>/captures/_all/<flow>/`.
 */
export function discoveredDirs(flow: Pick<VisualFlowConfig, "id" | "discover">, channel: string, configDir: string, workDir: string): string[] {
  const dir = flow.discover?.dir;
  return dir !== undefined ? [join(resolve(configDir, dir), channel), resolve(configDir, dir)] : [join(workDir, "captures", channel, flow.id), join(workDir, "captures", "_all", flow.id)];
}

function discoveredFor(flow: VisualFlowConfig, options: IngestVisualsOptions): { dir: string; manifest: DiscoveredManifest } | undefined {
  for (const dir of discoveredDirs(flow, options.channel, options.configDir, options.workDir)) {
    const manifest = readDiscoveredManifest(dir);
    if (manifest) return { dir, manifest };
  }
  return undefined;
}

type CapturedSteps = Record<string, Partial<Record<VisualTheme, string>>>;

/** Absolute paths of a flow's screenshots recorded in `everdoc capture`'s manifest (this channel's, else the shared ones). */
function manifestCaptures(manifest: CaptureManifest, flowId: string, channel: string, workDir: string): CapturedSteps | undefined {
  const steps = manifest.flows[flowId]?.[channel] ?? manifest.flows[flowId]?.[ANY_CHANNEL];
  if (!steps) return undefined;
  return Object.fromEntries(Object.entries(steps).map(([step, themes]) => [step, Object.fromEntries(Object.entries(themes).map(([theme, path]) => [theme, resolve(workDir, path as string)]))]));
}

/** Extensions a committed capture may have, in order of preference (recompressed copies first). */
export const CAPTURE_EXTENSIONS = [".webp", ".png", ".jpg", ".jpeg"] as const;

/**
 * Screenshots of a flow whose `capture.dir` is committed: `<dir>/<channel>/<step>.<theme>.<ext>` when
 * captured for one channel, else `<dir>/<step>.<theme>.<ext>`. Undefined when the directory holds none.
 */
export function capturedInDir(dir: string, channel: string, steps: readonly { id: string }[]): CapturedSteps | undefined {
  const find = (step: string, theme: VisualTheme) => {
    for (const base of [join(dir, channel), dir]) for (const ext of CAPTURE_EXTENSIONS) if (existsSync(join(base, `${step}.${theme}${ext}`))) return join(base, `${step}.${theme}${ext}`);
    return undefined;
  };
  const out: CapturedSteps = {};
  for (const step of steps) {
    const themes: Partial<Record<VisualTheme, string>> = {};
    for (const theme of VISUAL_THEMES) {
      const path = find(step.id, theme);
      if (path) themes[theme] = path;
    }
    if (Object.keys(themes).length > 0) out[step.id] = themes;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function staticSources(image: string | { dark?: string; light?: string }): Partial<Record<VisualTheme, { path: string; repo: boolean }>> {
  if (typeof image === "string") return { light: { path: image, repo: true } };
  const out: Partial<Record<VisualTheme, { path: string; repo: boolean }>> = {};
  if (image.light) out.light = { path: image.light, repo: true };
  if (image.dark) out.dark = { path: image.dark, repo: true };
  return out;
}

async function readImage(options: IngestVisualsOptions, path: string, repo: boolean): Promise<Buffer | undefined> {
  if (repo && !isAbsolute(path)) {
    const relative = path.replace(/^\.\//, "");
    const sha = git(options.repoDir, ["rev-parse", "--verify", "--quiet", `${options.commit}:${relative}`], { allowFailure: true }).trim();
    if (/^[0-9a-f]{40,64}$/.test(sha)) {
      const blob = (await readBlobs(options.repoDir, [sha])).get(sha);
      if (blob) return blob;
    }
  }
  const file = isAbsolute(path) ? path : resolve(options.configDir, path);
  return existsSync(file) ? readFileSync(file) : undefined;
}

/** Pixel size of a PNG, JPEG, or WebP image, when its header can be read. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // PNG: signature, then the IHDR chunk.
  if (view.length >= 24 && view.readUInt32BE(0) === 0x89504e47 && view.toString("ascii", 12, 16) === "IHDR") {
    return positive(view.readUInt32BE(16), view.readUInt32BE(20));
  }
  // JPEG: walk the markers to the first start-of-frame.
  if (view.length >= 4 && view[0] === 0xff && view[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < view.length) {
      if (view[offset] !== 0xff) return undefined;
      const marker = view[offset + 1] as number;
      const length = view.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return positive(view.readUInt16BE(offset + 7), view.readUInt16BE(offset + 5));
      offset += 2 + length;
    }
    return undefined;
  }
  // WebP: RIFF container with a VP8, VP8L, or VP8X chunk.
  if (view.length >= 30 && view.toString("ascii", 0, 4) === "RIFF" && view.toString("ascii", 8, 12) === "WEBP") {
    const chunk = view.toString("ascii", 12, 16);
    if (chunk === "VP8X") return positive(1 + view.readUIntLE(24, 3), 1 + view.readUIntLE(27, 3));
    if (chunk === "VP8L") {
      const bits = view.readUInt32LE(21);
      return positive(1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff));
    }
    if (chunk === "VP8 ") return positive(view.readUInt16LE(26) & 0x3fff, view.readUInt16LE(28) & 0x3fff);
  }
  return undefined;
}

function positive(width: number, height: number): { width: number; height: number } | undefined {
  return width > 0 && height > 0 ? { width, height } : undefined;
}
