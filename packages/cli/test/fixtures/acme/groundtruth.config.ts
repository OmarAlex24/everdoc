import { defineConfig } from "@groundtruth/sdk";

export default defineConfig({
  repo: { url: "https://github.com/acme/acme", name: "Acme" },
  channels: {
    stable: { tag: /^v\d+\.\d+\.\d+$/ },
    nightly: { branch: "main" },
  },
  compare: [{ base: "stable", head: "nightly" }],
  docs: { include: ["README.md", "docs/**/*.md"] },
  groups: { clients: ["apps/web", "apps/desktop"], server: ["apps/api"] },
  subsystems: { from: "commit-scope" },
  flows: { maxKeyFlows: 5, pin: ["GET /api/users"] },
});
