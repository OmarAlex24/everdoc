import type { Hash, Id } from "./core.js";

/**
 * Visual walkthroughs: ordered screenshots of a user-facing flow, either captured from the
 * running app (`everdoc capture`) or ingested from images in the repository. Images are copied
 * next to the site as content-hashed assets; the snapshot records their paths and hashes.
 */

export const VISUAL_THEMES = ["light", "dark"] as const;
export type VisualTheme = (typeof VISUAL_THEMES)[number];

/** `capture`: scripted steps; `discover`: screens found in the route table; `static`: committed images. */
export const VISUAL_FLOW_SOURCES = ["capture", "discover", "static"] as const;
export type VisualFlowSource = (typeof VISUAL_FLOW_SOURCES)[number];

/** One screenshot asset. */
export interface VisualImage {
  /** Path below the channel's visuals directory (`<flowId>/<file>`), served at `assets/visuals/<channel>/<path>`. */
  path: string;
  /** Hash of the image bytes (also part of the file name). */
  hash: Hash;
  width?: number;
  height?: number;
}

export interface VisualFlowStep {
  id: string;
  title: string;
  caption?: string;
  /** App route shown in the step, e.g. `/settings`. */
  route?: string;
  /** Reference entity (UI route, RPC, ...) the step exercises. */
  linkedEntity?: Id;
  /** Screenshot per theme; `light` doubles as the default when a flow has a single theme. */
  images: Partial<Record<VisualTheme, VisualImage>>;
}

export interface VisualFlow {
  id: string;
  title: string;
  description?: string;
  source: VisualFlowSource;
  steps: VisualFlowStep[];
}
