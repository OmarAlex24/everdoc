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
  visualFlows: [
    {
      id: "find-a-user",
      title: "Find a user",
      description: "From the home page to a user's profile.",
      steps: [
        { id: "home", title: "Home", caption: "The landing page lists recent users.", route: "/", image: { light: "docs/screens/home-light.png", dark: "docs/screens/home-dark.png" } },
        { id: "profile", title: "User profile", caption: "Each user has a profile page.", route: "/users/$userId", linkedEntity: "GET /api/users/:id", image: { light: "docs/screens/user-light.png", dark: "docs/screens/user-dark.png" } },
      ],
    },
  ],
});
