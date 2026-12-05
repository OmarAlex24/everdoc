import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import { everdoc } from "./src/node/integration.ts";

const base = process.env.EVERDOC_BASE ?? "/";
const site = process.env.EVERDOC_SITE_URL || undefined;

export default defineConfig({
  output: "static",
  base,
  ...(site ? { site } : {}),
  ...(process.env.EVERDOC_OUT_DIR ? { outDir: process.env.EVERDOC_OUT_DIR } : {}),
  trailingSlash: "ignore",
  build: { format: "file", inlineStylesheets: "never" },
  integrations: [react(), everdoc()],
  devToolbar: { enabled: false },
  // Page scripts ship as cached files instead of being inlined in each of the (often thousands of) pages.
  vite: { plugins: [tailwindcss()], build: { assetsInlineLimit: 0 } },
});
