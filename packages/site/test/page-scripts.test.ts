import { afterEach, describe, expect, it, vi } from "vitest";

/** The few DOM pieces page-scripts touches, faked: elements with parents, `<details>`, and listeners. */
class FakeElement {
  parentElement: FakeElement | null = null;
  scrolled = 0;
  constructor(
    readonly id = "",
    private readonly href?: string,
  ) {}
  getAttribute(name: string) {
    return name === "href" ? (this.href ?? null) : null;
  }
  closest(selector: string) {
    for (let node: FakeElement | null = this; node; node = node.parentElement) if (selector === 'a[href^="#"]' && node.href?.startsWith("#")) return node;
    return null;
  }
  scrollIntoView() {
    this.scrolled++;
  }
}
class FakeDetails extends FakeElement {
  open = false;
}

function page(hash: string) {
  const details = new FakeDetails("feature-tech");
  const section = new FakeElement("rpc");
  section.parentElement = details;
  const jump = new FakeElement("", "#feature-tech");
  const byId = new Map<string, FakeElement>([
    [details.id, details],
    [section.id, section],
  ]);
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const on = (type: string, listener: (event: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  const codeBlock = { querySelector: () => null, appendChild: vi.fn() };
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLDetailsElement", FakeDetails);
  vi.stubGlobal("document", {
    documentElement: { dataset: {} },
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelectorAll: (selector: string) => (selector === ".code-block" ? [codeBlock] : []),
    createElement: () => ({ setAttribute: vi.fn(), addEventListener: vi.fn(), removeAttribute: vi.fn() }),
    addEventListener: on,
  });
  vi.stubGlobal("window", { location: { hash }, addEventListener: on, dispatchEvent: vi.fn() });
  return { details, section, jump, codeBlock, fire: (type: string, event: unknown = {}) => listeners.get(type)?.forEach((listener) => listener(event)) };
}

const load = async () => {
  vi.resetModules();
  await import("../src/lib/page-scripts.js");
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("page scripts", () => {
  it.each(["#%", "#api%", "#%E0%A4%A"])("survive the malformed fragment %s and still add copy buttons", async (hash) => {
    const dom = page(hash);
    await expect(load()).resolves.toBeUndefined();
    expect(dom.codeBlock.appendChild).toHaveBeenCalledTimes(1);
    expect(dom.details.open).toBe(false);
    expect(() => dom.fire("hashchange")).not.toThrow();
  });

  it("opens the disclosure around a percent-encoded fragment on load", async () => {
    const dom = page("#%72pc");
    await load();
    expect(dom.details.open).toBe(true);
    expect(dom.section.scrolled).toBe(1);
  });

  it("re-opens a disclosure closed by hand when its same-page link is clicked again (no hashchange)", async () => {
    const dom = page("#feature-tech");
    await load();
    expect(dom.details.open).toBe(true);
    dom.details.open = false;
    dom.fire("click", { target: dom.jump });
    expect(dom.details.open).toBe(true);
    dom.fire("click", { target: new FakeElement("", "#%") });
    dom.fire("click", { target: new FakeElement("", "https://example.com/") });
  });
});
