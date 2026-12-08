/**
 * Shared domain-stem text normalization for feature configuration and clustering.
 * Kept in the SDK so both config validation and the engine agree byte-for-byte.
 */

/**
 * Invariant English nouns whose trailing `s` is not a plural. Stripping it would mangle
 * the domain stem (`status` → `statu`), so these never singularize.
 */
const INVARIANT_NOUNS = new Set([
  "status", "canvas", "redis", "series", "species", "kubernetes", "news", "alias", "basis", "lens", "postgres", "atlas", "oasis", "bias", "cosmos", "chaos", "ethos", "pathos", "logos",
]);

/** Nouns ending in `-ie` whose plural `-ies` singularizes by dropping `s`, not `ies` → `y`. */
const IE_PLURALS = new Set(["cookies", "movies", "zombies", "selfies", "goalies", "brownies", "hoodies"]);

/** Nouns ending in `-che` whose plural `-ches` singularizes by dropping `s`, not `es`. */
const CHE_KEEP_E = new Set(["caches", "niches", "avalanches", "headaches"]);

/** Endings whose trailing `s` is part of the root word, never an English plural. */
const INVARIANT_ENDING = /(?:us|is|ss|as|os)$/;

/** Sibilant `-es` plurals whose singular drops `-es` (`branches` → `branch`, `statuses` → `status`). */
const SIBILANT_ES = /(?:ch|sh|x|z|ss|us|as)es$/;

/** Conservative singularization: invariant nouns, `-es`, and `-ies` plurals are never mangled. */
export function singularizeDomainStem(stem: string): string {
  if (INVARIANT_NOUNS.has(stem) || INVARIANT_ENDING.test(stem)) return stem;
  if (IE_PLURALS.has(stem) || CHE_KEEP_E.has(stem)) return stem.slice(0, -1);
  if (stem.endsWith("ies") && stem.length > 4) return `${stem.slice(0, -3)}y`;
  if (SIBILANT_ES.test(stem) && stem.length > 4) return stem.slice(0, -2);
  if (stem.endsWith("s") && stem.length > 3) return stem.slice(0, -1);
  return stem;
}

/**
 * Normalizes a config-provided feature stem/slug: lowercase kebab; simple single-token
 * entries are singularized (`"reports"` → `"report"`). Compound slugs are left intact:
 * blindly singularizing their final token mangles abbreviations (`workflow-vcs` → `workflow-vc`).
 */
export function normalizeFeatureStem(raw: string): string {
  const kebab = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return kebab.includes("-") ? kebab : singularizeDomainStem(kebab);
}
