import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";
import { buildBrand } from "../lib/brand.js";
import { siteData } from "../lib/data.js";
import { finalizeSite } from "./finalize.js";

/** Astro integration: after the static build, copy data files and emit the Cloudflare MCP worker. */
export function everdoc(): AstroIntegration {
  return {
    name: "@everdoc/site",
    hooks: {
      "astro:build:done": ({ dir, logger }) => {
        const dataDir = process.env["EVERDOC_DATA_DIR"];
        if (!dataDir) throw new Error("EVERDOC_DATA_DIR is not set");
        const visualsRoot = process.env["EVERDOC_VISUALS_ROOT"];
        const { logo, og } = buildBrand();
        const result = finalizeSite({ outDir: fileURLToPath(dir), dataDir, base: process.env["EVERDOC_BASE"] ?? "/", ...(visualsRoot ? { visualsRoot } : {}), ...(logo ? { logo: logo.source } : {}), ...(og ? { ogImage: og.source } : {}), log: (message) => logger.warn(message) }, siteData());
        logger.info(`copied ${result.dataFiles} data files, ${result.assetFiles} screenshots${result.worker ? ", wrote _worker.js for /mcp" : ""}`);
      },
    },
  };
}
