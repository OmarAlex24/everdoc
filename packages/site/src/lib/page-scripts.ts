/**
 * Page behaviour shared by every page (theme toggle, opening the llms.txt dialog, copy buttons on
 * code blocks, and the "On this page" highlight), loaded as one cached module instead of being
 * inlined in each page. The theme is still applied by an inline script in <head>, before paint.
 */
const root = document.documentElement;

document.getElementById("everdoc-theme")?.addEventListener("click", () => {
  const next = root.dataset["theme"] === "dark" ? "light" : "dark";
  root.dataset["theme"] = next;
  try {
    localStorage.setItem("everdoc-theme", next);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
});

// "Connect agent" buttons outside the header island open its dialog; a click before the island
// hydrates leaves a flag the island reads when it mounts.
for (const button of document.querySelectorAll("[data-open-llms]")) {
  button.addEventListener("click", () => {
    root.dataset["openLlms"] = "1";
    window.dispatchEvent(new CustomEvent("everdoc:open-llms"));
  });
}

/** The element ID a fragment (`#id`, percent-encoded or not) names; empty for a malformed one such as `#%`. */
const fragmentId = (hash: string): string => {
  try {
    return decodeURIComponent(hash.replace(/^#/, ""));
  } catch {
    return "";
  }
};

// A fragment link into a closed disclosure (a feature's technical reference, or a section inside it)
// opens the disclosure and its ancestors first, then scrolls to the target. Same-page links run it
// on click too: following a link to the hash already in the URL fires no `hashchange`, so a
// reference closed by hand would otherwise stay closed.
const reveal = (hash: string) => {
  const id = fragmentId(hash);
  const target = id ? document.getElementById(id) : null;
  let opened = false;
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement && !node.open) {
      node.open = true;
      opened = true;
    }
  }
  if (opened) target?.scrollIntoView();
};
reveal(window.location.hash);
window.addEventListener("hashchange", () => reveal(window.location.hash));
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href^="#"]') : null;
  if (link) reveal(link.getAttribute("href") ?? "");
});

// Copy buttons on rendered code blocks: in the language header when there is one.
const COPY_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
for (const block of document.querySelectorAll(".code-block")) {
  const bar = block.querySelector(":scope > .code-bar");
  const label = (icon: string, text: string) => (bar ? `${icon}<span>${text}</span>` : icon);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "code-copy";
  button.setAttribute("aria-label", "Copy code");
  button.innerHTML = label(COPY_ICON, "Copy");
  button.addEventListener("click", () => {
    const text = block.querySelector("pre")?.innerText ?? "";
    const done = () => {
      button.innerHTML = label(CHECK_ICON, "Copied");
      button.setAttribute("data-copied", "");
      setTimeout(() => {
        button.innerHTML = label(COPY_ICON, "Copy");
        button.removeAttribute("data-copied");
      }, 1400);
    };
    navigator.clipboard?.writeText(text).then(done, () => {});
  });
  (bar ?? block).appendChild(button);
}

// "On this page": highlight the section in view. Entries without a target element on the page
// (walkthrough steps) follow the `everdoc:toc` event their island sends with the active ID.
const toc = document.getElementById("everdoc-toc");
window.addEventListener("everdoc:toc", (event) => {
  const id = (event as CustomEvent<string>).detail;
  for (const link of toc?.querySelectorAll<HTMLAnchorElement>("a") ?? []) link.dataset["active"] = String(link.getAttribute("href") === `#${id}`);
});
if (toc && "IntersectionObserver" in window) {
  const fragment = (link: Element) => fragmentId(link.getAttribute("href") ?? "");
  const links = [...toc.querySelectorAll<HTMLAnchorElement>("a")];
  const targets = links.map((link) => (fragment(link) ? document.getElementById(fragment(link)) : null)).filter((target): target is HTMLElement => target !== null);
  const visible = new Set<Element>();
  const mark = () => {
    const active = targets.find((target) => visible.has(target));
    if (!active) return;
    for (const link of links) link.dataset["active"] = String(fragment(link) === active.id);
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      mark();
    },
    { rootMargin: "-72px 0px -60% 0px" },
  );
  for (const target of targets) observer.observe(target);
}
