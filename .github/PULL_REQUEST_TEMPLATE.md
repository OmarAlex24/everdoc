<!-- Thanks for contributing. Keep the pull request focused on one change; see CONTRIBUTING.md. -->

## What changed

<!-- The change, in a few sentences. -->

## Why

<!-- The problem it solves, or the issue it closes (Closes #123). -->

## How it was verified

<!-- Tick only what you actually ran. Remove lines that do not apply. -->

- [ ] `pnpm build`
- [ ] `pnpm typecheck`
- [ ] `pnpm test` (new behavior has tests; a bug fix has a test that fails without it)
- [ ] `pnpm pack:check`
- [ ] Built and served a real atlas, and checked the changed pages in a browser (no console errors, no failed requests)
- [ ] Checked the HTML size of the budgeted pages (layout or page changes): `/` and `/<channel>/architecture` < 100 KB, `/<channel>/flows` and `/<channel>/reference/env` < 80 KB

## Screenshots

<!-- Required for any change under packages/site: before and after, light and dark, plus a mobile width if layout changed. -->

## Checklist

- [ ] No repository-specific code in `packages/*/src` (no project names, paths, or special cases)
- [ ] Output stays deterministic and works with no LLM (`llm.mode: "off"`)
- [ ] Docs updated (README, package README, or `docs/`) where behavior or config changed
- [ ] I have read and can explain every line of this diff, including any AI-assisted parts
