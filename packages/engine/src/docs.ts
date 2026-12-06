import { posix } from "node:path";
import { hashContent, makeEntityId, type DocDrift, type DocHeading, type DocLink, type DocMention, type DocPage, type Id, type RefEntity } from "@everdoc/ir";

export interface DocsInput {
  /** Docs to index: path → raw Markdown. */
  pages: ReadonlyMap<string, string>;
  /** Every tracked path of the commit (for link validation). */
  trackedFiles: ReadonlySet<string>;
  entities: readonly RefEntity[];
  /** ISO date of the last commit touching each path (docs and entity sources). */
  lastModified: ReadonlyMap<string, string>;
  drift: boolean;
}

/** GitHub-style heading slug. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
}

interface ParsedDoc {
  title: string;
  headings: DocHeading[];
  links: Array<{ target: string; text: string; line: number }>;
  codeSpans: Array<{ text: string; line: number }>;
}

/** Parses headings, links, and inline code spans (fenced code blocks are skipped). */
export function parseMarkdown(path: string, text: string): ParsedDoc {
  const headings: DocHeading[] = [];
  const links: ParsedDoc["links"] = [];
  const codeSpans: ParsedDoc["codeSpans"] = [];
  const slugCounts = new Map<string, number>();
  let fence: string | undefined;
  let frontmatter = false;
  let title: string | undefined;
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (index === 0 && raw.trim() === "---") {
      frontmatter = true;
      return;
    }
    if (frontmatter) {
      if (raw.trim() === "---") frontmatter = false;
      else {
        const match = /^title:\s*["']?(.+?)["']?\s*$/.exec(raw);
        if (match && !title) title = match[1];
      }
      return;
    }
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      const marker = (fenceMatch[1] as string)[0] as string;
      if (fence === undefined) fence = marker;
      else if (fence === marker) fence = undefined;
      return;
    }
    if (fence !== undefined) return;
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw);
    if (heading) {
      const depth = (heading[1] as string).length;
      const textValue = (heading[2] as string).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();
      const base = slugify(textValue);
      const count = slugCounts.get(base) ?? 0;
      slugCounts.set(base, count + 1);
      headings.push({ depth, text: textValue, slug: count === 0 ? base : `${base}-${count}` });
      if (depth === 1 && !title) title = textValue.replace(/`/g, "");
    }
    // Inline code spans (also strips them before link scanning).
    let withoutCode = raw;
    for (const match of raw.matchAll(/(`+)([^`]+?)\1/g)) {
      codeSpans.push({ text: (match[2] as string).trim(), line });
      withoutCode = withoutCode.replace(match[0], " ".repeat(match[0].length));
    }
    for (const match of withoutCode.matchAll(/!?\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      links.push({ text: match[1] as string, target: match[2] as string, line });
    }
    const reference = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+".*")?\s*$/.exec(withoutCode);
    if (reference) links.push({ text: "", target: reference[1] as string, line });
    for (const match of withoutCode.matchAll(/<a\s[^>]*href="([^"]+)"/g)) links.push({ text: "", target: match[1] as string, line });
  });
  return { title: title ?? posix.basename(path).replace(/\.(md|mdx)$/i, ""), headings, links, codeSpans };
}

/**
 * Standard OS, shell, XDG, Windows, proxy, and runtime environment variables that repositories read
 * from the host rather than defining as their own configuration contract.
 */
const STANDARD_ENV_VARS = new Set([
  "PATH",
  "HOME",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "SSH_AUTH_SOCK",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_DIRS",
  "XDG_DATA_DIRS",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEPATH",
  "HOMEDRIVE",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "PROGRAMFILES",
  "PATHEXT",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NO_COLOR",
  "FORCE_COLOR",
  "CLICOLOR",
  "CLICOLOR_FORCE",
  "CI",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
]);

/** Keys under which an entity may be mentioned in prose code spans. */
function mentionKeys(entity: RefEntity): string[] {
  // External binaries and standard host env vars are not symbols defined by the repository.
  if (entity.kind === "external-process") return [];
  if (entity.kind === "env-var" && STANDARD_ENV_VARS.has(entity.name)) return [];
  const keys = new Set<string>([entity.name]);
  switch (entity.kind) {
    case "rpc":
      keys.add(entity.method);
      break;
    case "ipc-channel":
      keys.add(entity.channel);
      break;
    case "http-route":
      keys.add(entity.path);
      keys.add(`${entity.method} ${entity.path}`);
      break;
    case "route":
      keys.add(entity.path);
      break;
    case "cli-command":
      keys.add(entity.command.join(" "));
      // Only add multi-word subcommands (e.g. `service restart`); bare single words like `start`
      // collide with ordinary prose and method names.
      if (entity.command.length > 2) keys.add(entity.command.slice(1).join(" "));
      break;
    default:
      break;
  }
  return [...keys].filter((key) => key.length >= 3);
}

const ENV_LIKE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;

/**
 * Indexes hand-written docs and checks them against the code: link targets must
 * exist in the commit, code spans are matched to entities, and a page is
 * `stale` when code it mentions changed after the page was last edited.
 */
export function analyzeDocs(input: DocsInput): DocPage[] {
  const index = new Map<string, Id>();
  const sorted = [...input.entities].sort((a, b) => (a.id < b.id ? -1 : 1));
  // Prefer specific kinds over generic ones when a key is ambiguous.
  const priority = (entity: RefEntity) => (entity.kind === "schema" || entity.kind === "event" ? 1 : 0);
  for (const entity of [...sorted].sort((a, b) => priority(a) - priority(b))) {
    for (const key of mentionKeys(entity)) if (!index.has(key)) index.set(key, entity.id);
  }
  const entityById = new Map(input.entities.map((entity) => [entity.id, entity]));
  const envPrefixes = new Map<string, number>();
  for (const entity of input.entities) {
    if (entity.kind !== "env-var") continue;
    const prefix = entity.name.split("_")[0] as string;
    envPrefixes.set(prefix, (envPrefixes.get(prefix) ?? 0) + 1);
  }
  const trackedDirs = new Set<string>();
  for (const file of input.trackedFiles) {
    let dir = posix.dirname(file);
    while (dir !== "." && !trackedDirs.has(dir)) {
      trackedDirs.add(dir);
      dir = posix.dirname(dir);
    }
  }
  const parsed = new Map<string, ParsedDoc>();
  for (const [path, text] of input.pages) parsed.set(path, parseMarkdown(path, text));

  const pages: DocPage[] = [];
  for (const [path, text] of [...input.pages.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const doc = parsed.get(path) as ParsedDoc;
    const links: DocLink[] = [];
    const drift: DocDrift[] = [];
    for (const link of doc.links) {
      const out: DocLink = { target: link.target, line: link.line };
      if (link.text) out.text = link.text;
      const target = link.target;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) {
        links.push(out);
        continue;
      }
      const [rawPath, anchor] = target.split("#") as [string, string | undefined];
      const decoded = safeDecode(rawPath.split("?")[0] as string);
      let resolvedPath: string | undefined;
      if (decoded === "") resolvedPath = path;
      else {
        const joined = decoded.startsWith("/") ? decoded.slice(1) : posix.join(posix.dirname(path), decoded);
        resolvedPath = posix.normalize(joined).replace(/\/$/, "");
      }
      let broken = resolvedPath.startsWith("..") || !(input.trackedFiles.has(resolvedPath) || trackedDirs.has(resolvedPath) || resolvedPath === ".");
      if (!broken && anchor && parsed.has(resolvedPath)) {
        const targetDoc = parsed.get(resolvedPath) as ParsedDoc;
        if (!targetDoc.headings.some((heading) => heading.slug === anchor.toLowerCase())) broken = true;
      }
      if (!broken && parsed.has(resolvedPath) && resolvedPath !== path) out.resolved = makeEntityId("doc", resolvedPath);
      if (broken) {
        out.broken = true;
        drift.push({ kind: "broken-link", severity: "warning", message: `Broken link to \`${target}\``, line: link.line });
      }
      links.push(out);
    }

    const mentions: DocMention[] = [];
    const seenMentions = new Set<string>();
    for (const span of doc.codeSpans) {
      const text = span.text.replace(/\(\)$/, "").replace(/^\$\s+/, "");
      const entity = index.get(text);
      if (entity) {
        const key = `${entity}\0${span.line}`;
        if (!seenMentions.has(key)) {
          seenMentions.add(key);
          mentions.push({ entity, text: span.text, line: span.line });
        }
      } else if (input.drift && ENV_LIKE.test(text) && !STANDARD_ENV_VARS.has(text) && (envPrefixes.get(text.split("_")[0] as string) ?? 0) >= 3) {
        drift.push({ kind: "unknown-entity", severity: "info", message: `\`${text}\` looks like an environment variable but none is read in code`, line: span.line });
      }
    }

    const updatedAt = input.lastModified.get(path);
    if (input.drift && updatedAt) {
      const reported = new Set<Id>();
      for (const mention of mentions) {
        if (reported.has(mention.entity)) continue;
        const entity = entityById.get(mention.entity);
        const changed = entity ? input.lastModified.get(entity.source.path) : undefined;
        if (entity && changed && Date.parse(changed) > Date.parse(updatedAt)) {
          reported.add(mention.entity);
          drift.push({
            kind: "stale-mention",
            severity: "info",
            entity: mention.entity,
            line: mention.line,
            message: `\`${mention.text}\` is defined in ${entity.source.path}, changed ${changed.slice(0, 10)} after this page (${updatedAt.slice(0, 10)})`,
          });
        }
      }
    }

    const status = drift.some((item) => item.kind === "broken-link")
      ? "broken"
      : drift.some((item) => item.kind === "stale-mention" || item.kind === "unknown-entity")
        ? "stale"
        : "fresh";
    const page: DocPage = {
      id: makeEntityId("doc", path),
      path,
      title: doc.title,
      headings: doc.headings,
      links,
      mentions,
      drift,
      hash: hashContent(text),
      status,
    };
    if (updatedAt) page.updatedAt = updatedAt;
    pages.push(page);
  }
  return pages;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
