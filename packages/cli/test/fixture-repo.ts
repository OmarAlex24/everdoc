import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/acme", import.meta.url));

/**
 * Copies the fixture into a fresh git repository with a deterministic history:
 * `v1.0.0` → `v1.1.0` (stable) → one more commit on `main` (nightly).
 */
export function createFixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "everdoc-acme-"));
  const repo = join(root, "repo");
  cpSync(FIXTURE_DIR, repo, { recursive: true });
  let tick = 0;
  const git = (...args: string[]) => {
    const date = `2026-01-0${1 + Math.min(tick, 8)}T12:00:00Z`;
    execFileSync("git", args, {
      cwd: repo,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Acme Dev",
        GIT_AUTHOR_EMAIL: "dev@acme.test",
        GIT_COMMITTER_NAME: "Acme Dev",
        GIT_COMMITTER_EMAIL: "dev@acme.test",
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: root,
      },
    });
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "feat(api): initial Acme monorepo");
  git("tag", "v1.0.0");
  tick++;
  appendFileSync(join(repo, "docs/architecture.md"), "\nThe CLI exposes `acme serve`.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "docs(cli): document acme serve (#7)");
  git("tag", "v1.1.0");
  tick++;
  appendFileSync(join(repo, "apps/api/src/db.ts"), "\nexport const TABLE = process.env.USERS_TABLE ?? \"users\";\n");
  // The profile screen looks different on nightly (in dark), so walkthroughs can compare that step.
  cpSync(join(repo, "docs/screens/home-dark.png"), join(repo, "docs/screens/user-dark.png"));
  git("add", "-A");
  git("commit", "-q", "-m", "feat(api)!: name the users table", "-m", "BREAKING CHANGE: storage layout changed");
  return repo;
}
