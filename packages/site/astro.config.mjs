import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import { groundtruth } from "./src/node/integration.ts";

const base = process.env.GROUNDTRUTH_BASE ?? "/";
const site = process.env.GROUNDTRUTH_SITE_URL || undefined;

export default defineConfig({
  output: "static",
  base,
  ...(site ? { site } : {}),
  ...(process.env.GROUNDTRUTH_OUT_DIR ? { outDir: process.env.GROUNDTRUTH_OUT_DIR } : {}),
  trailingSlash: "ignore",
  build: { format: "file", inlineStylesheets: "never" },
  integrations: [react(), groundtruth()],
  devToolbar: { enabled: false },
  vite: { plugins: [tailwindcss()] },
});
