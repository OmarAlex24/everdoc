import { HTTP_METHODS, makeEntityId, type Field, type HttpRouteEntity, type RouteEntity } from "@groundtruth/ir";
import { defineExtractor, staticString } from "@groundtruth/sdk";
import { sinkData } from "./util.js";

interface Framework {
  name: string;
  deps: readonly string[];
  /** Route directories relative to the workspace. */
  roots: readonly string[];
  style: "flat" | "directory";
}

const FRAMEWORKS: readonly Framework[] = [
  { name: "tanstack-router", deps: ["@tanstack/react-router", "@tanstack/solid-router", "@tanstack/react-start", "@tanstack/start"], roots: ["src/routes", "app/routes", "routes"], style: "flat" },
  { name: "remix", deps: ["@remix-run/react", "@remix-run/dev", "@react-router/dev"], roots: ["app/routes"], style: "flat" },
  { name: "next", deps: ["next"], roots: ["app", "src/app", "pages", "src/pages"], style: "directory" },
  { name: "expo-router", deps: ["expo-router"], roots: ["app", "src/app"], style: "directory" },
];

const ROUTE_FILE = /\.(tsx|ts|jsx|js|mdx)$/;

interface RouteFile {
  id: string;
  path: string;
  file: string;
  framework: string;
  kind: "page" | "layout" | "api";
  params: string[];
}

/** TanStack/Remix flat routes: `_layout.posts.$postId.tsx`, `posts/route.tsx`, `(group)/x.tsx`. */
function flatRoute(rel: string): { id: string; path: string; params: string[]; root: boolean } | undefined {
  const stem = rel.replace(ROUTE_FILE, "").replace(/\.lazy$/, "");
  const parts = stem.split("/").flatMap((dir) => dir.replace(/\[\.\]/g, "\u0000").split(".")).map((part) => part.replace(/\u0000/g, "."));
  if (parts.some((part) => part.startsWith("-"))) return undefined;
  if (parts[parts.length - 1] === "route") parts.pop();
  if (parts.length === 1 && parts[0] === "__root") return { id: "__root__", path: "/", params: [], root: true };
  const idParts: string[] = [];
  const urlParts: string[] = [];
  const params: string[] = [];
  for (const part of parts) {
    if (part === "index") continue;
    if (/^\(.*\)$/.test(part)) continue;
    idParts.push(part);
    if (part.startsWith("_")) continue;
    const clean = part.replace(/_$/, "");
    if (clean === "$") urlParts.push("*");
    else if (/^\{-\$(\w+)\}$/.test(clean)) {
      const name = /^\{-\$(\w+)\}$/.exec(clean)?.[1] as string;
      params.push(name);
      urlParts.push(`:${name}?`);
    } else if (clean.startsWith("$")) {
      params.push(clean.slice(1));
      urlParts.push(`:${clean.slice(1)}`);
    } else urlParts.push(clean);
  }
  const isIndex = parts[parts.length - 1] === "index";
  return { id: `/${idParts.join("/")}${isIndex ? "/" : ""}`, path: `/${urlParts.join("/")}`, params, root: false };
}

/** Next.js / Expo Router directory routes: `app/(group)/blog/[slug]/page.tsx`. */
function directoryRoute(rel: string, root: string, framework: string): { id: string; path: string; params: string[]; kind: RouteFile["kind"] } | undefined {
  const stem = rel.replace(ROUTE_FILE, "");
  const parts = stem.split("/");
  const last = parts[parts.length - 1] as string;
  const isPages = /(^|\/)pages$/.test(root);
  let kind: RouteFile["kind"] = "page";
  if (framework === "next" && !isPages) {
    if (last === "page") kind = "page";
    else if (last === "layout") kind = "layout";
    else if (last === "route") kind = "api";
    else return undefined;
    parts.pop();
  } else if (framework === "expo-router") {
    if (last === "_layout") {
      kind = "layout";
      parts.pop();
    } else if (last.startsWith("+") || last.startsWith("_")) return undefined;
    else if (last === "index") parts.pop();
  } else {
    if (last.startsWith("_")) return undefined;
    if (last === "index") parts.pop();
    if (parts[0] === "api") kind = "api";
  }
  const params: string[] = [];
  const url: string[] = [];
  for (const part of parts) {
    if (/^\(.*\)$/.test(part) || part.startsWith("@")) continue;
    const catchAll = /^\[\[?\.\.\.(\w+)\]?\]$/.exec(part);
    const dynamic = /^\[(\w+)\]$/.exec(part);
    if (catchAll) {
      params.push(catchAll[1] as string);
      url.push("*");
    } else if (dynamic) {
      params.push(dynamic[1] as string);
      url.push(`:${dynamic[1]}`);
    } else url.push(part);
  }
  const path = `/${url.join("/")}`;
  return { id: `${path}#${kind}`, path, params, kind };
}

/**
 * UI routes from file-based routers: TanStack Router / Remix flat routes
 * (`src/routes/`), Next.js `app/` and `pages/`, and Expo Router `app/`.
 * TanStack `createFileRoute("/id")` literals take precedence over file names.
 */
export const routesExtractor = defineExtractor({
  name: "routes",
  version: "1",
  description: "File-based UI routes (TanStack Router, Remix, Next.js, Expo Router)",
  sinks: [
    { id: "tanstack-file-route", module: ["@tanstack/react-router", "@tanstack/solid-router", "@tanstack/react-start"], callee: "createFileRoute", fact: "route.tanstack.id", args: [{ index: 0, role: "path" }], follow: false },
  ],
  async workspace(ctx) {
    let manifest: Record<string, Record<string, string> | undefined> = {};
    try {
      manifest = JSON.parse(await ctx.readFile(ctx.workspace.manifest.path)) as typeof manifest;
    } catch {
      return;
    }
    const deps = new Set([...Object.keys(manifest["dependencies"] ?? {}), ...Object.keys(manifest["devDependencies"] ?? {})]);
    for (const framework of FRAMEWORKS) {
      if (!framework.deps.some((dep) => deps.has(dep))) continue;
      for (const root of framework.roots) {
        const files = await ctx.listFiles([`${root}/**/*.{tsx,ts,jsx,js,mdx}`]);
        if (files.length === 0) continue;
        const base = ctx.workspace.path === "." ? root : `${ctx.workspace.path}/${root}`;
        for (const file of files) {
          const rel = file.slice(base.length + 1);
          if (framework.style === "flat") {
            const route = flatRoute(rel);
            if (!route || route.root) continue;
            ctx.emit({ type: "route.file", key: route.id, source: { path: file }, data: { framework: framework.name, path: route.path, params: route.params, kind: "page" } });
          } else {
            const route = directoryRoute(rel, root, framework.name);
            if (!route) continue;
            ctx.emit({ type: "route.file", key: route.id, source: { path: file }, data: { framework: framework.name, path: route.path, params: route.params, kind: route.kind } });
          }
        }
        break;
      }
    }
  },
  link(ctx) {
    const fileIds = new Map<string, string>();
    for (const fact of ctx.facts.query({ type: "route.tanstack.id" })) {
      const id = staticString(sinkData(fact).args.path);
      if (id) fileIds.set(fact.source.path, id);
    }
    const routes: RouteFile[] = [];
    for (const fact of ctx.facts.query({ type: "route.file" })) {
      const data = fact.data as { framework: string; path: string; params: string[]; kind: RouteFile["kind"] };
      let id = fact.key;
      let path = data.path;
      let params = data.params;
      const declared = fileIds.get(fact.source.path);
      if (declared && data.framework === "tanstack-router") {
        const parsed = flatRoute(`${declared.replace(/^\//, "").replace(/\//g, ".") || "index"}.tsx`);
        id = declared;
        if (parsed && !parsed.root) {
          path = parsed.path;
          params = parsed.params;
        }
      }
      routes.push({ id: `${fact.workspace ?? ""}${id}`, path, file: fact.source.path, framework: data.framework, kind: data.kind, params });
    }
    routes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const program = ctx.program;
    for (const route of routes) {
      const workspace = ctx.workspaceOf(route.file);
      if (route.kind === "api") {
        const exported = new Set((program?.declarations(route.file) ?? []).filter((decl) => decl.exported).map((decl) => decl.name));
        const methods = HTTP_METHODS.filter((method) => exported.has(method));
        for (const method of methods.length > 0 ? methods : (["ANY"] as const)) {
          const id = makeEntityId("http-route", method, route.path);
          const entity: HttpRouteEntity = { id, kind: "http-route", name: `${method} ${route.path}`, method, path: route.path, source: { path: route.file }, attributes: { framework: route.framework } };
          if (workspace) entity.workspace = workspace;
          ctx.addEntity(entity);
          ctx.addLink({ entity: id, role: "handle", source: { path: route.file } });
        }
        continue;
      }
      // Index routes (ids ending in `/`) never nest children; other routes do when ids extend them.
      const isLayout = route.kind === "layout" || (!route.id.endsWith("/") && routes.some((other) => other !== route && other.framework === route.framework && other.id.startsWith(`${route.id}/`)));
      const local = route.id.slice((workspace ?? "").length);
      const id = makeEntityId("route", ...(workspace ? [workspace.replace(/^workspace:/, "")] : []), local || "/");
      const entity: RouteEntity = { id, kind: "route", name: route.path, path: route.path, framework: route.framework, source: { path: route.file } };
      if (workspace) entity.workspace = workspace;
      if (isLayout) entity.layout = true;
      if (route.params.length > 0) entity.params = route.params.map((name): Field => ({ name: name.replace(/\?$/, ""), type: { kind: "primitive", name: "string" } }));
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: { path: route.file } });
    }
  },
});
