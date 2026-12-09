import { describe, expect, it } from "vitest";
import { DEFAULT_SOURCE_FILES, ExtractorDefinitionError, defineExtractor, type Extractor } from "../src/index.js";

describe("defineExtractor", () => {
  it("defaults files for file hooks and sinks", () => {
    const ext = defineExtractor({
      name: "electron-ipc",
      sinks: [
        {
          id: "handle",
          module: "electron",
          callee: "ipcMain.handle",
          fact: "ipc.handle",
          entity: "ipc-channel",
          args: [
            { index: 0, role: "name" },
            { index: 1, role: "handler" },
          ],
        },
      ],
    });
    expect(ext.files).toEqual(DEFAULT_SOURCE_FILES);
    expect(defineExtractor({ name: "readme", file() {} }).files).toEqual(DEFAULT_SOURCE_FILES);
  });


  it("accepts feature-flag reporting on the link context", () => {
    const ext = defineExtractor({
      name: "feature-flags",
      link(ctx) {
        ctx.addFeatureFlag?.({
          id: "feature-flag:workflowsEnabled",
          key: "workflowsEnabled",
          kind: "setting",
          source: { path: "packages/contracts/src/settings.ts", line: 3 },
        });
      },
    });
    expect(ext.name).toBe("feature-flags");
  });

  it("keeps explicit files and returns link-only extractors untouched", () => {
    const fileExt = defineExtractor({ name: "md", files: ["**/*.md"], file() {} });
    expect(fileExt.files).toEqual(["**/*.md"]);
    const linkOnly: Extractor = { name: "linker", link() {} };
    expect(defineExtractor(linkOnly)).toBe(linkOnly);
  });

  it("allows multiple properties of the same object argument", () => {
    expect(() =>
      defineExtractor({
        name: "routes",
        sinks: [
          {
            id: "route",
            callee: "createRoute",
            fact: "route",
            args: [
              { index: 0, role: "path", property: "path" },
              { index: 0, role: "handler", property: "component" },
            ],
          },
        ],
      }),
    ).not.toThrow();
  });

  it.each<[string, Extractor, RegExp]>([
    ["non-kebab name", { name: "ElectronIPC", link() {} }, /kebab-case/],
    ["no work", { name: "empty" }, /at least one of/],
    ["empty files", { name: "x", files: [], file() {} }, /`files` must not be empty/],
    [
      "duplicate sink ids",
      { name: "x", sinks: [{ id: "a", callee: "f", fact: "f" }, { id: "a", callee: "g", fact: "g" }] },
      /duplicate sink id "a"/,
    ],
    ["missing callee", { name: "x", sinks: [{ id: "a", callee: "", fact: "f" }] }, /needs a `callee`/],
    ["missing fact", { name: "x", sinks: [{ id: "a", callee: "f", fact: "" }] }, /needs a `fact` type/],
    [
      "bad arg index",
      { name: "x", sinks: [{ id: "a", callee: "f", fact: "f", args: [{ index: -1, role: "name" }] }] },
      /invalid arg index -1/,
    ],
    [
      "duplicate arg",
      {
        name: "x",
        sinks: [{ id: "a", callee: "f", fact: "f", args: [{ index: 0, role: "name" }, { index: 0, role: "path" }] }],
      },
      /maps arg 0 more than once/,
    ],
    [
      "member sink with args",
      { name: "x", sinks: [{ id: "env", callee: "process.env", match: "member", fact: "env", args: [{ index: 0, role: "name" }] }] },
      /takes no args/,
    ],
  ])("rejects %s", (_label, ext, message) => {
    expect(() => defineExtractor(ext)).toThrow(ExtractorDefinitionError);
    expect(() => defineExtractor(ext)).toThrow(message);
  });
});
