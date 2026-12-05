import { posix } from "node:path";
import { makeEntityId, type Role, type Runtime, type Workspace } from "@groundtruth/ir";
import { defineExtractor, type DiscoverCtx } from "@groundtruth/sdk";
import { parse as parseYaml } from "yaml";
import { lex } from "./lexer.js";

interface SwiftProject {
  dir: string;
  name: string;
  manifest: string;
  platforms: Set<string>;
  app: boolean;
}

const MOBILE = /^(ios|tvos|watchos|visionos)$/i;

async function read(ctx: DiscoverCtx, path: string): Promise<string | undefined> {
  try {
    return await ctx.readFile(path);
  } catch {
    return undefined;
  }
}

/** XcodeGen `project.yml`: `name`, and `targets` with `type`/`platform`. */
function xcodegen(text: string): { name?: string; platforms: string[]; app: boolean } | undefined {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return undefined;
  }
  const record = doc && typeof doc === "object" ? (doc as Record<string, unknown>) : undefined;
  const targets = record?.["targets"];
  if (!record || !targets || typeof targets !== "object") return undefined;
  const platforms: string[] = [];
  let app = false;
  for (const target of Object.values(targets as Record<string, unknown>)) {
    const entry = target && typeof target === "object" ? (target as Record<string, unknown>) : {};
    const platform = entry["platform"];
    for (const value of Array.isArray(platform) ? platform : [platform]) if (typeof value === "string") platforms.push(value);
    if (typeof entry["type"] === "string" && /^application/.test(entry["type"])) app = true;
  }
  return { ...(typeof record["name"] === "string" ? { name: record["name"] } : {}), platforms, app };
}

/** SwiftPM `Package.swift`: `name:`, `platforms: [.iOS(...)]`, executable targets. */
function swiftPackage(text: string): { name?: string; platforms: string[]; app: boolean } {
  const name = /Package\s*\(\s*name\s*:\s*"([^"]+)"/.exec(text)?.[1];
  const platforms = [...text.matchAll(/\.(iOS|macOS|tvOS|watchOS|visionOS|macCatalyst)\s*\(/g)].map((match) => match[1] as string);
  return { ...(name ? { name } : {}), platforms, app: /\.(executableTarget|iOSApplication)\s*\(/.test(text) };
}

/** Xcode `project.pbxproj`: SDK roots and application product types. */
function pbxproj(text: string): { platforms: string[]; app: boolean } {
  const platforms = [...text.matchAll(/SDKROOT = (\w+);/g)].map((match) => (match[1] === "iphoneos" ? "iOS" : match[1] === "macosx" ? "macOS" : (match[1] as string)));
  return { platforms, app: /productType = "com\.apple\.product-type\.application"/.test(text) };
}

/**
 * Discovers Swift/Xcode apps and packages (XcodeGen `project.yml`, SwiftPM `Package.swift`,
 * `*.xcodeproj`) that are not native modules of a JS/TS or Cargo package, so a repository's
 * iOS/macOS app sits next to its other workspaces and can be wired to FFI crates it embeds.
 */
export const swiftWorkspacesExtractor = defineExtractor({
  name: "swift-workspaces",
  version: "1",
  description: "Swift/Xcode apps and packages, and Swift call sites for cross-language bridges",
  files: ["**/*.swift"],
  async discover(ctx) {
    const files = new Set(ctx.files);
    const hasHostManifest = (dir: string) => {
      // A Swift project inside a JS/TS or Cargo package is that package's native module.
      for (let current = dir; current !== "." && current !== ""; current = posix.dirname(current)) {
        if (files.has(`${current}/package.json`) || files.has(`${current}/Cargo.toml`)) return true;
      }
      return false;
    };
    const projects = new Map<string, SwiftProject>();
    const add = (dir: string, manifest: string, info: { name?: string; platforms: string[]; app: boolean }) => {
      if (hasHostManifest(dir) || (dir === "." && (files.has("package.json") || files.has("Cargo.toml")))) return;
      const existing = projects.get(dir);
      if (existing) {
        for (const platform of info.platforms) existing.platforms.add(platform);
        existing.app ||= info.app;
        return;
      }
      projects.set(dir, { dir, name: info.name ?? (dir === "." ? "app" : posix.basename(dir)), manifest, platforms: new Set(info.platforms), app: info.app });
    };
    for (const path of ctx.files) {
      const base = posix.basename(path);
      if (base === "project.yml" && /(^|\n)targets\s*:/.test((await read(ctx, path)) ?? "")) {
        const info = xcodegen((await read(ctx, path)) ?? "");
        if (info) add(posix.dirname(path), path, info);
      } else if (base === "Package.swift") {
        add(posix.dirname(path), path, swiftPackage((await read(ctx, path)) ?? ""));
      } else if (base === "project.pbxproj" && /\.xcodeproj$/.test(posix.dirname(path))) {
        const xcodeproj = posix.dirname(path);
        add(posix.dirname(xcodeproj), path, { name: posix.basename(xcodeproj, ".xcodeproj"), ...pbxproj((await read(ctx, path)) ?? "") });
      }
    }
    // Keep outermost projects only (a Package.swift inside an XcodeGen app belongs to the app).
    const dirs = [...projects.keys()].sort();
    const kept = dirs.filter((dir) => !dirs.some((other) => other !== dir && (other === "." || dir.startsWith(`${other}/`))));
    const workspaces: Workspace[] = kept.map((dir) => {
      const project = projects.get(dir) as SwiftProject;
      const runtimes = new Set<Runtime>();
      for (const platform of project.platforms) runtimes.add(MOBILE.test(platform) ? "ios" : "native");
      if (runtimes.size === 0) runtimes.add("ios");
      const role: Role = project.app ? "app" : "library";
      return {
        id: makeEntityId("workspace", project.name),
        name: project.name,
        path: dir,
        role,
        runtimes: [...runtimes].sort(),
        dependencies: [],
        entrypoints: [],
        manifest: { path: project.manifest },
      };
    });
    return workspaces.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  },
  file(ctx) {
    if (ctx.language !== "swift") return;
    const tokens = lex(ctx.text, { swift: true });
    const imports = new Set<string>();
    const calls: Array<[string, number]> = [];
    const seen = new Set<string>();
    for (let i = 0; i < tokens.length && calls.length < 4000; i++) {
      const tok = tokens[i];
      if (tok?.k !== "id") continue;
      if (tok.v === "import" && tokens[i + 1]?.k === "id" && (i === 0 || tokens[i - 1]?.line !== tok.line)) {
        imports.add(tokens[i + 1]?.v as string);
        continue;
      }
      if (tokens[i + 1]?.k === "(" && tokens[i - 1]?.v !== "func" && tokens[i - 1]?.v !== "init") {
        const key = `${tok.v}:${tok.line}`;
        if (!seen.has(key)) {
          seen.add(key);
          calls.push([tok.v, tok.line]);
        }
      }
    }
    ctx.emit({ type: "swift.file", key: ctx.path, source: { path: ctx.path }, data: { imports: [...imports].sort(), calls } });
  },
});
