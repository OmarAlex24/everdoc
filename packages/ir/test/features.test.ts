import { describe, expect, it } from "vitest";
import { splitFeaturesByTier, type Feature } from "../src/index.js";

function feature(slug: string, score: number, tier?: "product" | "internal"): Feature {
  return {
    id: `feature:${slug}`,
    slug,
    title: slug,
    seeds: [],
    workspaces: [],
    modules: [],
    entities: [],
    flows: [],
    score,
    ...(tier ? { tier } : {}),
  };
}

describe("splitFeaturesByTier", () => {
  it("uses deterministic rank order in each tier and defaults missing tiers to product", () => {
    const input = [
      feature("z-internal", 90, "internal"),
      feature("legacy-product", 80),
      feature("a-internal", 70, "internal"),
      feature("b-product", 60, "product"),
    ];
    const split = splitFeaturesByTier(input);
    expect(split.product.map((item) => item.slug)).toEqual(["legacy-product", "b-product"]);
    expect(split.internal.map((item) => item.slug)).toEqual(["z-internal", "a-internal"]);
    expect(input.map((item) => item.slug)).toEqual(["z-internal", "legacy-product", "a-internal", "b-product"]);
  });
});
