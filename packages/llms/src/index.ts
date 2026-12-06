/**
 * @everdoc/llms — deterministic Markdown and LLM-facing exports of Everdoc
 * snapshots and diffs: `llms.txt`, `llms-full.txt`, and a Markdown mirror of the site.
 * Depends only on `@everdoc/ir`, so the CLI, the static site, and the MCP server share it.
 */
export { renderLlmsTxt, type LlmsChannel, type LlmsTxtContext } from "./llms-txt.js";
export { renderLlmsFullTxt } from "./full.js";
export { renderMarkdownPages } from "./pages.js";
export { renderDiffMarkdown, diffLinkOptions, comparePagePath, type DiffMarkdownOptions } from "./diff-md.js";
export { withFrontmatter, canonicalUrl, renderComparePage, type FrontmatterFields, type MarkdownPageOptions } from "./frontmatter.js";
export { planPages, permalink, slug, rpcNamespace, httpGroup, schemaGroups, rankFlows, isKeyFlow, flowDocPath, relLink, MAX_FLOW_PAGES, MAX_SCHEMAS_PER_PAGE, type EntityPage, type PagePlan } from "./plan.js";
export { buildSiteManifest, SITE_MANIFEST_FILE, type SiteManifest } from "./manifest.js";
export { renderAgentsRulesMarkdown, renderSkillMarkdown, renderCursorRuleMdc, renderRulesBody, renderRulesPage, renderInsightsPage, renderFindingsPage, renderFileFindingsBody, skillName, RULE_CATEGORY_TITLES, type RulesMarkdownOptions } from "./guardrails.js";
