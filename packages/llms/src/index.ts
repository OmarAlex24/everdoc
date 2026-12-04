/**
 * @groundtruth/llms — deterministic Markdown and LLM-facing exports of Groundtruth
 * snapshots and diffs: `llms.txt`, `llms-full.txt`, and a Markdown mirror of the site.
 * Depends only on `@groundtruth/ir`, so the CLI, the static site, and the MCP server share it.
 */
export { renderLlmsTxt, type LlmsChannel, type LlmsTxtContext } from "./llms-txt.js";
export { renderLlmsFullTxt } from "./full.js";
export { renderMarkdownPages, comparePagePath } from "./pages.js";
export { renderDiffMarkdown, type DiffMarkdownOptions } from "./diff-md.js";
export { planPages, permalink, slug, rpcNamespace, httpGroup, schemaModule, relLink, type EntityPage, type PagePlan } from "./plan.js";
export { buildSiteManifest, SITE_MANIFEST_FILE, type SiteManifest } from "./manifest.js";
