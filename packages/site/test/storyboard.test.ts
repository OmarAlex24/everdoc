import type { VisualFlow } from "@groundtruth/ir";
import { describe, expect, it } from "vitest";
import { changedVisualSteps } from "../src/lib/insights.js";

const image = (hash: string) => ({ path: `tour/${hash}.png`, hash, width: 2880, height: 1800 });
const flow = (steps: Record<string, { light?: string; dark?: string }>): VisualFlow => ({
  id: "tour",
  title: "Tour",
  source: "capture",
  steps: Object.entries(steps).map(([id, images]) => ({
    id,
    title: id,
    images: { ...(images.light ? { light: image(images.light) } : {}), ...(images.dark ? { dark: image(images.dark) } : {}) },
  })),
});

describe("changedVisualSteps", () => {
  it("compares only the steps whose screenshots differ in some theme", () => {
    const stable = flow({ home: { light: "a", dark: "b" }, profile: { light: "c", dark: "d" }, settings: { light: "e" } });
    const nightly = flow({ home: { light: "a", dark: "b" }, profile: { light: "c", dark: "x" }, settings: { light: "e", dark: "f" }, extra: { light: "g" } });
    expect([...changedVisualSteps(stable, nightly)].sort()).toEqual(["profile", "settings"]);
  });

  it("finds nothing to compare when every channel shares the same captures", () => {
    const shared = flow({ home: { light: "a", dark: "b" }, profile: { light: "c", dark: "d" } });
    expect(changedVisualSteps(shared, structuredClone(shared)).size).toBe(0);
  });
});
