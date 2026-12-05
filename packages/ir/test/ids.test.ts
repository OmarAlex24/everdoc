import { describe, expect, it } from "vitest";
import { formatPermalink, isRefEntityKind, makeEdgeId, makeEntityId, parseEntityId } from "../src/index.js";

describe("makeEntityId / parseEntityId", () => {
  it("builds readable, stable IDs", () => {
    expect(makeEntityId("env-var", "DATABASE_URL")).toBe("env-var:DATABASE_URL");
    expect(makeEntityId("cli-command", "everdoc", "build")).toBe("cli-command:everdoc:build");
    expect(makeEntityId("step", "flow", 3)).toBe("step:flow:3");
  });

  it("escapes separators so arbitrary parts round-trip", () => {
    const id = makeEntityId("http-route", "GET", "/users/:id", "100%");
    expect(id).toBe("http-route:GET:/users/%3Aid:100%25");
    expect(parseEntityId(id)).toEqual({ kind: "http-route", parts: ["GET", "/users/:id", "100%"] });
    const literal = makeEntityId("event", "%3A");
    expect(parseEntityId(literal).parts).toEqual(["%3A"]);
  });

  it("builds edge IDs from node IDs", () => {
    const from = makeEntityId("workspace", "@a/web");
    const to = makeEntityId("workspace", "@a/server");
    const id = makeEdgeId(from, "imports", to);
    expect(parseEntityId(id)).toEqual({ kind: "edge", parts: [from, "imports", to] });
  });

  it("rejects unknown kinds, missing parts, and empty parts", () => {
    expect(() => makeEntityId("nope" as never, "x")).toThrow(/unknown kind/);
    expect(() => makeEntityId("rpc")).toThrow(/at least one part/);
    expect(() => makeEntityId("rpc", "a", "")).toThrow(/part 1 of "rpc" is empty/);
    expect(() => parseEntityId("nope:x")).toThrow(/unknown kind/);
    expect(() => parseEntityId("rpc")).toThrow(/malformed/);
    expect(() => parseEntityId("rpc:a::b")).toThrow(/malformed/);
  });

  it("distinguishes reference entity kinds", () => {
    expect(isRefEntityKind("mcp-tool")).toBe(true);
    expect(isRefEntityKind("workspace")).toBe(false);
  });
});

describe("formatPermalink", () => {
  const sha = "0123456789abcdef";

  it("formats GitHub permalinks with line ranges", () => {
    expect(formatPermalink("https://github.com/pingdotgg/t3code", sha, { path: "apps/server/src/main.ts", line: 10, endLine: 20 })).toBe(
      "https://github.com/pingdotgg/t3code/blob/0123456789abcdef/apps/server/src/main.ts#L10-L20",
    );
    expect(formatPermalink("https://github.com/a/b/", sha, { path: "x.ts", line: 5, endLine: 5 })).toBe(
      "https://github.com/a/b/blob/0123456789abcdef/x.ts#L5",
    );
    expect(formatPermalink("https://github.com/a/b.git", sha, { path: "./README.md" })).toBe(
      "https://github.com/a/b/blob/0123456789abcdef/README.md",
    );
  });

  it("converts SSH remotes and encodes path segments", () => {
    expect(formatPermalink("git@github.com:a/b.git", sha, { path: "routes/threads.$id [x].tsx", line: 1 })).toBe(
      "https://github.com/a/b/blob/0123456789abcdef/routes/threads.%24id%20%5Bx%5D.tsx#L1",
    );
  });

  it("uses GitLab's blob path and range syntax", () => {
    expect(formatPermalink("https://gitlab.com/g/p", sha, { path: "a.ts", line: 1, endLine: 4 })).toBe(
      "https://gitlab.com/g/p/-/blob/0123456789abcdef/a.ts#L1-4",
    );
  });

  it("requires a commit", () => {
    expect(() => formatPermalink("https://github.com/a/b", " ", { path: "a.ts" })).toThrow(/commit/);
  });
});
