/**
 * @groundtruth/llms — deterministic Markdown and LLM-facing exports of Groundtruth
 * snapshots and diffs: `llms.txt`, `llms-full.txt`, and a Markdown mirror of the site.
 * Depends only on `@groundtruth/ir`, so the CLI, the static site, and the MCP server share it.
 */
export { renderLlmsTxt, type LlmsChannel, type LlmsTxtContext } from "./llms-txt.js";
export { renderLlmsFullTxt } from "./full.js";
export { renderMarkdownPages, comparePagePath } from "./pages.js";
export { renderDiffMarkdown, diffLinkOptions, type DiffMarkdownOptions } from "./diff-md.js";
export { planPages, permalink, slug, rpcNamespace, httpGroup, schemaGroups, rankFlows, isKeyFlow, flowDocPath, relLink, MAX_FLOW_PAGES, MAX_SCHEMAS_PER_PAGE, type EntityPage, type PagePlan } from "./plan.js";
export { buildSiteManifest, SITE_MANIFEST_FILE, type SiteManifest } from "./manifest.js";
export { renderAgentsRulesMarkdown, renderSkillMarkdown, renderCursorRuleMdc, renderRulesBody, renderRulesPage, renderInsightsPage, skillName, RULE_CATEGORY_TITLES, type RulesMarkdownOptions } from "./guardrails.js";
