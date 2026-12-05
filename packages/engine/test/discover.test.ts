import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEntityId, type Diagnostic, type RefEntity, type RouteEntity } from "@everdoc/ir";
import type { VisualDiscoverConfig } from "@everdoc/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyScreen,
  DISCOVERED_MANIFEST,
  discoveredDirs,
  humanizeSegment,
  ingestVisualFlows,
  isRoutePattern,
  planDiscovery,
  readDiscoveredManifest,
  routeMatches,
  stablePath,
  stringifyDiscoveredManifest,
  visualsDir,
  type DiscoveredManifest,
} from "../src/index.js";
import { makePng } from "./png.js";

const route = (id: string, path: string, extra: Partial<RouteEntity> = {}): RouteEntity => ({ id: makeEntityId("route", "@acme/web", id), kind: "route", name: path, path, workspace: "workspace:@acme/web", source: { path: `apps/web/src/routes/${id.replace(/^\//, "").replace(/\//g, ".") || "index"}.tsx` }, ...extra });

const ROUTES: RefEntity[] = [
  route("/_app", "/", { layout: true }),
  route("/_app/", "/"),
  route("/_app/settings", "/settings", { layout: true }),
  route("/_app/settings/general", "/settings/general"),
  route("/_app/settings/open-source-licenses", "/settings/open-source-licenses"),
  route("/_app/settings/appearance", "/settings/appearance"),
  route("/_app/$threadId", "/:threadId"),
  route("/projects/$projectKey", "/projects/:projectKey"),
  route("/docs/$", "/docs/*"),
  route("/usage", "/usage"),
  route("/pair", "/pair"),
  route("/pair/confirm", "/pair/confirm"),
  route("/welcome", "/welcome"),
  { id: makeEntityId("route", "@acme/mobile", "/settings/general"), kind: "route", name: "/settings/general", path: "/settings/general", workspace: "workspace:@acme/mobile", source: { path: "apps/mobile/app/settings/general.tsx" } },
  { id: "rpc:x", kind: "rpc", name: "x", method: "x", source: { path: "a.ts" } } as RefEntity,
];
const WEB_ONLY: VisualDiscoverConfig = { from: "routes", readyUrl: "http://127.0.0.1:3000/", workspaces: ["apps/web"] };
const WORKSPACES = new Map([
  ["workspace:@acme/web", { name: "@acme/web", path: "apps/web" }],
  ["workspace:@acme/mobile", { name: "@acme/mobile", path: "apps/mobile" }],
]);
const plan = (discover: Partial<VisualDiscoverConfig> = {}, flow = { id: "screens", title: "App screens" }, reservedIds: string[] = []) => planDiscovery(ROUTES, { flow, discover: { ...WEB_ONLY, ...discover }, workspaces: WORKSPACES, reservedIds });

describe("route patterns", () => {
  it("recognizes parameter segments of every common router and matches exclude patterns", () => {
    for (const path of ["/users/:id", "/$environmentId/$threadId", "/docs/[slug]", "/files/*", "/[[...all]]"]) expect(isRoutePattern(path), path).toBe(true);
    for (const path of ["/", "/settings/general", "/a:b", "/price$"]) expect(isRoutePattern(path), path).toBe(false);
    expect(routeMatches("/pair", "/pair")).toBe(true);
    expect(routeMatches("/pair/confirm", "/pair")).toBe(true);
    expect(routeMatches("/pairing", "/pair")).toBe(false);
    expect(routeMatches("/settings/general", "/settings/*")).toBe(true);
    expect(routeMatches("/settings/a/b", "/settings/*")).toBe(false);
    expect(routeMatches("/settings/a/b", "/settings/**")).toBe(true);
    expect(routeMatches("/anything", "/")).toBe(false);
    expect(routeMatches("/", "/")).toBe(true);
    expect(humanizeSegment("open-source-licenses")).toBe("Open source licenses");
    expect(humanizeSegment("scheduledTasks")).toBe("Scheduled tasks");
    expect(humanizeSegment("")).toBe("Home");
  });
});

describe("planDiscovery", () => {
  it("groups static routes by first segment, keeps the rest in the flow's own walkthrough, and explains every skip", () => {
    const result = plan({ exclude: ["/pair"] });
    expect(result.flows.map((flow) => [flow.id, flow.title, flow.steps.map((step) => `${step.id}=${step.route.path}`)])).toEqual([
      ["settings", "Settings", ["index=/settings", "appearance=/settings/appearance", "general=/settings/general", "open-source-licenses=/settings/open-source-licenses"]],
      ["screens", "App screens", ["home=/", "usage=/usage", "welcome=/welcome"]],
    ]);
    const settings = result.flows[0];
    expect(settings?.description).toMatch(/Every Settings screen .* under \/settings/);
    expect(settings?.steps[0]?.title).toBe("Settings");
    expect(settings?.steps[3]).toMatchObject({ title: "Open source licenses", route: { entity: makeEntityId("route", "@acme/web", "/_app/settings/open-source-licenses"), file: "apps/web/src/routes/_app.settings.open-source-licenses.tsx" } });
    expect(settings?.steps[3]?.caption).toBe("The /settings/open-source-licenses screen, defined in apps/web/src/routes/_app.settings.open-source-licenses.tsx. Discovered from the route table and captured automatically.");
    // The page wins over the layout that serves the same URL.
    expect(result.flows[1]?.steps[0]?.route.entity).toBe(makeEntityId("route", "@acme/web", "/_app/"));
    expect(result.skipped).toEqual([
      { route: "/", reason: "duplicate", detail: makeEntityId("route", "@acme/web", "/_app") },
      { route: "/:threadId", reason: "parameterized", detail: "no routeParams value for threadId" },
      { route: "/docs/*", reason: "parameterized", detail: "no routeParams value for *" },
      { route: "/pair", reason: "excluded", detail: "/pair" },
      { route: "/pair/confirm", reason: "excluded", detail: "/pair" },
      { route: "/projects/:projectKey", reason: "parameterized", detail: "no routeParams value for projectKey" },
    ]);
  });

  it("fills parameters from routeParams, applies include and stripPrefixes, and filters by workspace", () => {
    const filled = plan({ routeParams: { projectKey: "demo app", threadId: "t-1" }, include: ["/projects/**", "/t-1"] });
    expect(filled.flows.map((flow) => flow.steps.map((step) => [step.route.path, step.route.pattern, step.id]))).toEqual([[["/projects/demo%20app", "/projects/:projectKey", "projects-demo-20app"], ["/t-1", "/:threadId", "t-1"]]]);
    expect(filled.flows[0]?.steps[1]?.caption).toContain("(route /:threadId)");
    expect(filled.skipped.filter((skip) => skip.reason === "not-included").map((skip) => skip.route)).toContain("/settings/general");

    const stripped = planDiscovery([route("/(main)/x", "/app/settings"), route("/(main)/y", "/app/billing")], { flow: { id: "s", title: "S" }, discover: { ...WEB_ONLY, stripPrefixes: ["/app/"] }, workspaces: WORKSPACES });
    expect(stripped.flows[0]?.steps.map((step) => step.route.path)).toEqual(["/billing", "/settings"]);

    const everyApp = plan({ workspaces: undefined, groupBy: "single", exclude: ["/pair"] });
    // The mobile app's /settings/general duplicates the web one: one screen per URL.
    expect(everyApp.flows).toHaveLength(1);
    expect(everyApp.flows[0]?.steps.map((step) => step.id)).toEqual(["home", "settings", "settings-appearance", "settings-general", "settings-open-source-licenses", "usage", "welcome"]);
    expect(everyApp.flows[0]?.steps.map((step) => step.title)).toContain("Settings / Open source licenses");
    expect(everyApp.skipped.some((skip) => skip.reason === "duplicate" && skip.route === "/settings/general")).toBe(true);
  });

  it("never reuses another walkthrough's ID and is deterministic", () => {
    const clash = plan({ exclude: ["/pair"] }, { id: "settings", title: "Everything else" }, ["screens"]);
    expect(clash.flows.map((flow) => flow.id)).toEqual(["settings-settings", "settings"]);
    const reserved = plan({ exclude: ["/pair"] }, { id: "screens", title: "App screens" }, ["settings"]);
    expect(reserved.flows.map((flow) => flow.id)).toEqual(["screens-settings", "screens"]);
    expect(JSON.stringify(plan({ exclude: ["/pair"] }))).toBe(JSON.stringify(planDiscovery([...ROUTES].reverse(), { flow: { id: "screens", title: "App screens" }, discover: { ...WEB_ONLY, exclude: ["/pair"] }, workspaces: WORKSPACES })));
    expect(planDiscovery([], { flow: { id: "s", title: "S" }, discover: WEB_ONLY })).toEqual({ flows: [], skipped: [] });
  });
});

describe("classifyScreen", () => {
  const probe = { requested: "/settings/general", finalUrl: "http://127.0.0.1:3000/settings/general", status: 200, text: "General settings. Notifications, sidebar order, and confirmations for this device.", title: "Acme", headings: ["General"] };

  it("accepts a rendered screen, trailing slashes and all", () => {
    expect(classifyScreen(probe)).toEqual({ ok: true });
    expect(classifyScreen({ ...probe, finalUrl: "http://127.0.0.1:3000/settings/general/?tab=1" })).toEqual({ ok: true });
  });

  it("skips HTTP errors, redirects, blank, 404, and error screens with a reason", () => {
    expect(classifyScreen({ ...probe, status: 404 })).toMatchObject({ ok: false, reason: "http-error", detail: "404", message: "HTTP 404" });
    expect(classifyScreen({ ...probe, finalUrl: "http://127.0.0.1:3000/pair?next=%2Fsettings" }, { skipIfUrlMatches: ["^/pair\\b"] })).toMatchObject({ ok: false, reason: "url-match", detail: "^/pair\\b", message: 'landed on /pair?next=%2Fsettings, which matches skipIfUrlMatches "^/pair\\b"' });
    expect(classifyScreen({ ...probe, finalUrl: "http://127.0.0.1:3000/login" }, { skipIfUrlMatches: ["[invalid"] })).toMatchObject({ reason: "redirect", detail: "/login" });
    expect(classifyScreen({ ...probe, finalUrl: "http://127.0.0.1:3000/x/[invalid" }, { skipIfUrlMatches: ["[invalid"] })).toMatchObject({ reason: "url-match" });
    expect(classifyScreen({ ...probe, finalUrl: "http://127.0.0.1:3000/settings/appearance" })).toMatchObject({ ok: false, reason: "redirect", detail: "/settings/appearance", message: "redirected to /settings/appearance" });
    expect(classifyScreen({ ...probe, finalUrl: "http://127.0.0.1:3000/draft/903ac6c3-d3cf-446a-8701-13718bbce7c9" })).toMatchObject({ reason: "redirect", detail: "/draft/:id", message: "redirected to /draft/903ac6c3-d3cf-446a-8701-13718bbce7c9" });
    expect(["/threads/42", "/t/0b5f9e2c4d1a7788", "/s/Xk2_9fPq0LmZ7aB3cD4eF", "/settings/general", "/users/ada", "/archive/deadbeefcafe"].map(stablePath)).toEqual(["/threads/:id", "/t/:id", "/s/:id", "/settings/general", "/users/ada", "/archive/deadbeefcafe"]);
    expect(classifyScreen({ ...probe, text: "  \n Loading  " })).toMatchObject({ ok: false, reason: "blank", message: "blank screen (7 characters of visible text, minimum 40)" });
    expect(classifyScreen({ ...probe, text: "Hi there" }, { minTextLength: 4 })).toEqual({ ok: true });
    expect(classifyScreen({ ...probe, headings: ["404"], text: "404 — This page could not be found. Go back home to continue browsing." })).toMatchObject({ reason: "not-found" });
    expect(classifyScreen({ ...probe, title: "Page not found · Acme" })).toMatchObject({ reason: "not-found", message: '404 screen ("Page not found · Acme")' });
    expect(classifyScreen({ ...probe, headings: ["Something went wrong"] })).toMatchObject({ reason: "error-screen" });
    expect(classifyScreen({ ...probe, headings: [], text: "Unexpected Application Error! Cannot read properties of undefined (reading 'id')" })).toMatchObject({ reason: "error-screen" });
    // A long, real screen that merely mentions an error is kept.
    expect(classifyScreen({ ...probe, text: `${"Diagnostics: recent logs and traces. ".repeat(30)} Something went wrong in thread 4.` })).toEqual({ ok: true });
  });
});

describe("discovered.json ingestion", () => {
  let root: string;
  const manifest: DiscoveredManifest = {
    version: 1,
    flow: "screens",
    source: { channel: "stable", commit: "a".repeat(40), ref: "v1.0.0" },
    flows: [
      {
        id: "settings",
        title: "Settings",
        description: "Every Settings screen.",
        steps: [
          { id: "general", title: "General", caption: "The /settings/general screen.", route: "/settings/general", linkedEntity: makeEntityId("route", "@acme/web", "/_app/settings/general"), themes: ["dark", "light"] },
          { id: "missing", title: "Missing", route: "/settings/missing", themes: ["light"] },
        ],
      },
      { id: "tour", title: "Clashes with a configured flow", steps: [{ id: "x", title: "X", route: "/x", themes: ["light"] }] },
    ],
    skipped: [{ route: "/settings/beta", reason: "redirect", detail: "/settings/general" }],
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "everdoc-discover-"));
    mkdirSync(join(root, "visuals/routes/settings"), { recursive: true });
    writeFileSync(join(root, "visuals/routes", DISCOVERED_MANIFEST), stringifyDiscoveredManifest(manifest));
    writeFileSync(join(root, "visuals/routes/settings/general.dark.png"), makePng(64, 40, [20, 20, 30]));
    writeFileSync(join(root, "visuals/routes/settings/general.light.png"), makePng(64, 40));
    mkdirSync(join(root, "visuals/tour"), { recursive: true });
    writeFileSync(join(root, "visuals/tour/home.light.png"), makePng(32, 20));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("round-trips the manifest deterministically and ignores files that are not one", () => {
    expect(readDiscoveredManifest(join(root, "visuals/routes"))).toEqual(manifest);
    expect(readFileSync(join(root, "visuals/routes", DISCOVERED_MANIFEST), "utf8")).toBe(`${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(root, "bad.json"), "{");
    mkdirSync(join(root, "broken"), { recursive: true });
    writeFileSync(join(root, "broken", DISCOVERED_MANIFEST), "{ nope");
    expect(readDiscoveredManifest(join(root, "broken"))).toBeUndefined();
    expect(readDiscoveredManifest(join(root, "nowhere"))).toBeUndefined();
    expect(discoveredDirs({ id: "screens", discover: { ...WEB_ONLY, dir: "visuals/routes" } }, "stable", root, "/work")).toEqual([join(root, "visuals/routes/stable"), join(root, "visuals/routes")]);
    expect(discoveredDirs({ id: "screens", discover: WEB_ONLY }, "stable", root, "/work")).toEqual(["/work/captures/stable/screens", "/work/captures/_all/screens"]);
  });

  it("turns each discovered walkthrough into a snapshot flow with hashed assets and linked routes", async () => {
    const workDir = join(root, ".everdoc");
    const diagnostics: Diagnostic[] = [];
    const general = ROUTES.find((entity) => entity.kind === "route" && entity.path === "/settings/general") as RefEntity;
    const flows = await ingestVisualFlows({
      flows: [
        { id: "tour", title: "Tour", capture: { readyUrl: "http://127.0.0.1:1", dir: "visuals/tour", steps: [{ id: "home", title: "Home" }] } },
        { id: "screens", title: "App screens", discover: { ...WEB_ONLY, dir: "visuals/routes" } },
        { id: "later", title: "Not captured", discover: { ...WEB_ONLY, dir: "visuals/none" } },
      ],
      channel: "stable",
      commit: "HEAD",
      repoDir: root,
      configDir: root,
      workDir,
      entities: [general],
      report: (diagnostic) => diagnostics.push(diagnostic),
    });
    expect(flows.map((flow) => [flow.id, flow.source])).toEqual([
      ["tour", "capture"],
      ["settings", "discover"],
    ]);
    const settings = flows[1];
    expect(settings).toMatchObject({ title: "Settings", description: "Every Settings screen.", steps: [{ id: "general", title: "General", caption: "The /settings/general screen.", route: "/settings/general", linkedEntity: general.id, images: { dark: { width: 64, height: 40 }, light: { width: 64, height: 40 } } }] });
    expect(settings?.steps).toHaveLength(1);
    expect(settings?.steps[0]?.images.dark?.path).toMatch(/^settings\/general\.dark\.[0-9a-f]{12}\.png$/);
    expect(readFileSync(join(visualsDir(workDir, "stable"), settings?.steps[0]?.images.light?.path as string)).equals(readFileSync(join(root, "visuals/routes/settings/general.light.png")))).toBe(true);
    expect(diagnostics.map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`).sort()).toEqual([
      'visual/duplicate-flow: Visual flow "screens": discovered walkthrough "tour" has the ID of another walkthrough; skipped',
      'visual/not-captured: Visual flow "later" has no discovered screens yet; run `everdoc capture`',
    ]);
  });

  it("prefers a channel's own discovered.json", async () => {
    mkdirSync(join(root, "visuals/routes/nightly/settings"), { recursive: true });
    writeFileSync(join(root, "visuals/routes/nightly", DISCOVERED_MANIFEST), stringifyDiscoveredManifest({ ...manifest, flows: [{ id: "settings", title: "Settings (nightly)", steps: [{ id: "beta", title: "Beta", route: "/settings/beta", themes: ["light"] }] }] }));
    writeFileSync(join(root, "visuals/routes/nightly/settings/beta.light.png"), makePng(50, 30));
    const ingest = (channel: string) => ingestVisualFlows({ flows: [{ id: "screens", title: "App screens", discover: { ...WEB_ONLY, dir: "visuals/routes" } }], channel, commit: "HEAD", repoDir: root, configDir: root, workDir: join(root, ".everdoc-channels"), entities: [], report: () => {} });
    expect((await ingest("nightly")).map((flow) => [flow.title, flow.steps.map((step) => step.id)])).toEqual([["Settings (nightly)", ["beta"]]]);
    expect((await ingest("stable")).map((flow) => [flow.title, flow.steps.map((step) => step.id)])).toEqual([["Settings", ["general"]]]);
  });
});
