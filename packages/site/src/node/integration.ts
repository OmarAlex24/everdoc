import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";
import { siteData } from "../lib/data.js";
import { finalizeSite } from "./finalize.js";

/** Astro integration: after the static build, copy data files and emit the Cloudflare MCP worker. */
export function groundtruth(): AstroIntegration {
  return {
    name: "@groundtruth/site",
    hooks: {
      "astro:build:done": ({ dir, logger }) => {
        const dataDir = process.env["GROUNDTRUTH_DATA_DIR"];
        if (!dataDir) throw new Error("GROUNDTRUTH_DATA_DIR is not set");
        const visualsRoot = process.env["GROUNDTRUTH_VISUALS_ROOT"];
        const result = finalizeSite({ outDir: fileURLToPath(dir), dataDir, base: process.env["GROUNDTRUTH_BASE"] ?? "/", ...(visualsRoot ? { visualsRoot } : {}), log: (message) => logger.warn(message) }, siteData());
        logger.info(`copied ${result.dataFiles} data files, ${result.assetFiles} screenshots${result.worker ? ", wrote _worker.js for /mcp" : ""}`);
      },
    },
  };
}
