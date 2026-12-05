import { defineConfig } from "@groundtruth/sdk";

export default defineConfig({
  repo: { url: "https://github.com/acme/polyglot" },
  site: { title: "Acme Polyglot Atlas", baseUrl: "https://acme.github.io/polyglot" },
  channels: {
    stable: { tag: /^v\d+\.\d+\.\d+$/ },
    nightly: { branch: "main" },
  },
  compare: [{ base: "stable", head: "nightly" }],
  exclude: ["groundtruth.config.ts"],
  flows: { maxKeyFlows: 6 },
});
