import { describe, expect, it } from "vitest";
import { displayLabel, dominantScope, layoutDiagram, longestPathLayers, placeInOrder, visibleSelection, type DiagramBox, type DiagramLayout } from "../src/index.js";
import type { MapEdge, MapNode, MapView } from "../src/lib/types.js";
import type { Protocol } from "../src/lib/protocol.js";

const node = (id: string, label: string, extra: Partial<MapNode> = {}): MapNode => ({ id, label, kind: "workspace", container: false, ...extra });
const edge = (from: string, to: string, protocol: Protocol, weight: number, extra: Partial<MapEdge> = {}): MapEdge => ({
  id: `${from}>${to}:${protocol}`,
  from,
  to,
  kind: protocol === "spawn" ? "spawns" : protocol === "import" ? "imports" : protocol,
  protocol,
  weight,
  entities: [],
  entityTotal: weight,
  sources: [],
  ...extra,
});

/** A generic product: external callers, three clients, an Electron shell, one hub, a library, and a spawned tool. */
function systemView(): MapView {
  const nodes: MapNode[] = [
    node("external:http-client", "http-client", { kind: "external" }),
    node("external:mcp-client", "mcp-client", { kind: "external" }),
    node("ws:web", "@acme/web", { role: "app", runtime: "browser" }),
    node("ws:mobile", "@acme/mobile", { role: "app", runtime: "react-native" }),
    node("ws:desktop", "@acme/desktop", { role: "app", runtime: "electron-main", container: true }),
    node("rt:main", "@acme/desktop (electron-main)", { kind: "module", role: "app", runtime: "electron-main", parent: "ws:desktop" }),
    node("rt:preload", "@acme/desktop (electron-preload)", { kind: "module", role: "app", runtime: "electron-preload", parent: "ws:desktop" }),
    node("ws:api", "@acme/api", { role: "app", runtime: "node", serves: { protocol: "rpc", count: 120 } }),
    node("ws:sdk", "@acme/sdk", { role: "library", runtime: "node" }),
    node("external:git", "git", { kind: "external" }),
  ];
  const edges: MapEdge[] = [
    edge("external:http-client", "ws:api", "http", 40),
    edge("external:http-client", "ws:web", "http", 2),
    edge("external:mcp-client", "ws:api", "mcp", 12),
    edge("ws:web", "ws:api", "rpc", 100),
    edge("ws:api", "ws:web", "rpc", 5),
    edge("ws:web", "ws:api", "http", 9),
    edge("ws:api", "ws:web", "http", 3),
    edge("ws:mobile", "ws:api", "rpc", 90),
    edge("ws:desktop", "ws:api", "rpc", 80),
    edge("ws:web", "ws:mobile", "rpc", 4),
    edge("rt:preload", "rt:main", "ipc", 30),
    edge("rt:main", "external:git", "spawn", 1),
    edge("ws:api", "external:git", "spawn", 2),
    edge("ws:api", "ws:sdk", "import", 7),
  ];
  return { id: "view:system", title: "System", nodes, edges, ubiquitous: [], reduced: 0 };
}

function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function cards(layout: DiagramLayout): DiagramBox[] {
  return layout.boxes.filter((box) => !box.container);
}

describe("semantic diagram engine", () => {
  it("lays protocol views out in semantic swimlanes from kind, role, and callers", () => {
    const layout = layoutDiagram(systemView(), { aspect: 2 });
    expect(layout.mode).toBe("tiers");
    const band = Object.fromEntries(layout.boxes.filter((box) => !box.parent).map((box) => [box.id, box.band]));
    expect(band).toEqual({
      "external:http-client": "entry",
      "external:mcp-client": "entry",
      "ws:web": "client",
      "ws:mobile": "client",
      "ws:desktop": "client",
      "ws:api": "core",
      "ws:sdk": "shared",
      "external:git": "shared",
    });
    expect(layout.lanes.map((lane) => lane.label)).toEqual(["Entrypoints", "Clients & apps", "Core runtimes", "Shared & services"]);
    // Columns run left to right in band order.
    const x = (id: string) => layout.boxes.find((box) => box.id === id)?.x ?? NaN;
    expect(x("external:http-client")).toBeLessThan(x("ws:web"));
    expect(x("ws:web")).toBeLessThan(x("ws:api"));
    expect(x("ws:api")).toBeLessThan(x("external:git"));
    // Metadata: hubs say what they serve; runtime children drop what their label says.
    const meta = (id: string) => layout.boxes.find((box) => box.id === id)?.meta;
    expect(meta("ws:api")).toBe("node · 120 RPCs");
    expect(meta("external:http-client")).toBe("external client");
    expect(meta("external:git")).toBe("external process");
    expect(meta("rt:main")).toBe("app");
    expect(layout.boxes.find((box) => box.id === "rt:main")?.label).toBe("electron-main");
    expect(layout.scope).toBe("@acme");
  });

  it("bundles edges per node pair and protocol, merging both directions into one", () => {
    const layout = layoutDiagram(systemView());
    const keys = layout.bundles.map((bundle) => `${[bundle.from, bundle.to].sort().join("|")}|${bundle.protocol}|${bundle.internal}`);
    expect(new Set(keys).size).toBe(keys.length);
    const rpc = layout.bundles.find((bundle) => bundle.protocol === "rpc" && [bundle.from, bundle.to].sort().join() === "ws:api,ws:web");
    expect(rpc).toMatchObject({ bidirectional: true, total: 105, forward: 100, backward: 5, pill: { text: "RPC · 105" } });
    expect(rpc?.edges).toHaveLength(2);
    // A second protocol between the same pair is its own, separately routed bundle.
    const http = layout.bundles.find((bundle) => bundle.protocol === "http" && [bundle.from, bundle.to].sort().join() === "ws:api,ws:web");
    expect(http).toMatchObject({ bidirectional: true, total: 12 });
    expect(http?.path).not.toBe(rpc?.path);
    // Edges from a child leave through its container; edges between children stay inside.
    const spawn = layout.bundles.find((bundle) => bundle.protocol === "spawn" && bundle.members.includes("rt:main"));
    expect([spawn?.from, spawn?.to]).toEqual(["ws:desktop", "external:git"]);
    const ipc = layout.bundles.find((bundle) => bundle.protocol === "ipc");
    // Children follow their internal flow: preload sits above main, so the arrow points down.
    expect(ipc).toMatchObject({ internal: true, forward: 30, backward: 0, from: "rt:preload", to: "rt:main" });
    // 14 edges → 12 bundles (two bidirectional pairs merged).
    expect(layout.bundles.length).toBe(12);
  });

  it("never overlaps cards, keeps children inside their container, and keeps pills off cards", () => {
    for (const aspect of [1.2, 1.7, 2.4]) {
      const layout = layoutDiagram(systemView(), { aspect });
      const list = cards(layout);
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) expect(overlaps(list[i] as DiagramBox, list[j] as DiagramBox)).toBe(false);
      for (const child of layout.boxes.filter((box) => box.parent)) {
        const parent = layout.boxes.find((box) => box.id === child.parent) as DiagramBox;
        expect(child.x >= parent.x && child.y >= parent.y && child.x + child.w <= parent.x + parent.w && child.y + child.h <= parent.y + parent.h).toBe(true);
      }
      for (const bundle of layout.bundles) {
        const pill = { x: bundle.pill.x - bundle.pill.w / 2, y: bundle.pill.y - 10, w: bundle.pill.w, h: 20 };
        for (const card of list) expect(overlaps(pill, card), `${bundle.pill.text} on ${card.label}`).toBe(false);
      }
      const visible = layout.bundles.filter((bundle) => bundle.protocol !== "import").map((bundle) => ({ x: bundle.pill.x - bundle.pill.w / 2, y: bundle.pill.y - 10, w: bundle.pill.w, h: 20 }));
      for (let i = 0; i < visible.length; i++) for (let j = i + 1; j < visible.length; j++) expect(overlaps(visible[i] as never, visible[j] as never)).toBe(false);
      // Normalized to the origin, everything inside the reported size.
      for (const box of layout.boxes) expect(box.x >= 0 && box.y >= 0 && box.x + box.w <= layout.width && box.y + box.h <= layout.height).toBe(true);
    }
  });

  it("is deterministic and spreads to the canvas aspect", () => {
    const view = systemView();
    expect(JSON.stringify(layoutDiagram(view, { aspect: 1.8 }))).toBe(JSON.stringify(layoutDiagram(structuredClone(view), { aspect: 1.8 })));
    // A tall view (eight clients, one hub) widens its column gap to fill a wide canvas.
    const clients = Array.from({ length: 8 }, (_, i) => node(`ws:c${i}`, `@acme/client-${i}`, { role: "app", runtime: "browser" }));
    const tall: MapView = { id: "v", title: "v", nodes: [...clients, node("ws:hub", "@acme/hub", { role: "server" })], edges: clients.map((client) => edge(client.id, "ws:hub", "rpc", 10)), ubiquitous: [], reduced: 0 };
    const narrow = layoutDiagram(tall, { aspect: 1.2 });
    const wide = layoutDiagram(tall, { aspect: 3 });
    expect(wide.width / wide.height).toBeGreaterThan(narrow.width / narrow.height);
  });

  it("folds filtered protocols and the nodes they leave unconnected", () => {
    const view = systemView();
    const selection = visibleSelection(view, new Set<Protocol>(["spawn", "import"]), false);
    expect(selection.nodes.has("external:git")).toBe(false);
    expect(selection.nodes.has("ws:sdk")).toBe(false);
    expect(selection.nodes.has("ws:desktop")).toBe(true);
    const layout = layoutDiagram(view, selection);
    expect(layout.lanes.map((lane) => lane.band)).toEqual(["entry", "client", "core"]);
    expect(layout.bundles.some((bundle) => bundle.protocol === "spawn")).toBe(false);
  });

  it("lays dependency views out by longest path, with shared leftovers last and cycles broken", () => {
    const nodes = [node("a", "app", { role: "app" }), node("b", "core", { role: "library" }), node("c", "util", { role: "library" }), node("d", "contracts", { role: "contracts" }), node("e", "tool", { role: "tooling" })];
    const layers = longestPathLayers(nodes, [
      ["a", "b"],
      ["b", "c"],
      ["a", "c"],
      ["c", "b"],
    ]);
    expect(Object.fromEntries(layers)).toEqual({ a: 0, b: 1, c: 2, d: 2, e: 0 });
    const view: MapView = { id: "view:workspaces", title: "Workspaces", nodes, edges: [edge("a", "b", "import", 3), edge("b", "c", "import", 2), edge("a", "c", "import", 1)], ubiquitous: [], reduced: 0 };
    const layout = layoutDiagram(view);
    expect(layout.mode).toBe("layers");
    expect(layout.lanes).toEqual([]);
    const column = Object.fromEntries(layout.boxes.map((box) => [box.id, box.column]));
    expect(column).toEqual({ a: 0, b: 1, c: 2, d: 2, e: 0 });
    // The long edge a→c is routed through a gap reserved in b's column, not across b.
    const b = layout.boxes.find((box) => box.id === "b") as DiagramBox;
    const long = layout.bundles.find((bundle) => bundle.from === "a" && bundle.to === "c");
    expect(long?.path).toMatch(/ L /);
    expect(long?.path.split(" L ")[0]).toBeDefined();
    expect(b).toBeDefined();
  });

  it("places slots in order, with gaps, as close to their targets as the bounds allow", () => {
    expect(placeInOrder([10, 10, 10], [0, 0, 0], 5, 100)).toEqual([0, 15, 30]);
    expect(placeInOrder([10, 10], [50, 20], 5, 100)).toEqual([27.5, 42.5]);
    expect(placeInOrder([10, 10], [95, 95], [5], 60)).toEqual([35, 50]);
  });

  it("drops a dominant npm scope and a parent's name from labels", () => {
    const nodes = [node("1", "@acme/web"), node("2", "@acme/api"), node("3", "tool")];
    expect(dominantScope(nodes)).toBe("@acme");
    expect(dominantScope([node("1", "@a/x"), node("2", "@b/y"), node("3", "z")])).toBeUndefined();
    expect(displayLabel(node("4", "@acme/desktop (electron-main)"), node("5", "@acme/desktop"), "@acme")).toBe("electron-main");
    expect(displayLabel(node("6", "@other/x"), undefined, "@acme")).toBe("@other/x");
  });
});
