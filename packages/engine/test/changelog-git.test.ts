import type { Feature, History } from "@everdoc/ir";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildFeatureChangelog } from "../src/changelog.js";
import { collectReleaseMembership, collectHistory } from "../src/history.js";
import { resolveConfig } from "@everdoc/sdk";

const feature: Feature = {
  id: "feature:checkout",
  slug: "checkout",
  title: "Checkout",
  seeds: [],
  workspaces: [],
  modules: [],
  entities: [],
  flows: [],
};

interface Repo {
  dir: string;
  run(...args: string[]): string;
  commit(file: string, content: string, message: string, date: string): string;
}

function makeRepo(root: string): Repo {
  const dir = join(root, "repo");
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  run("init", "-q", "-b", "main");
  return {
    dir,
    run,
    commit(file, content, message, date) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
      run("add", "-A");
      execFileSync("git", ["commit", "-q", "-m", message], {
        cwd: dir,
        env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      });
      return run("rev-parse", "HEAD").trim();
    },
  };
}

const roots: string[] = [];
function repoRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "everdoc-ancestry-"));
  roots.push(root);
  return root;
}
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function historyOf(repo: Repo): History {
  const config = resolveConfig({ repo: { url: "https://github.com/acme/app" }, channels: { stable: { tag: /^v\d+\.\d+\.\d+$/ } } });
  const head = repo.run("rev-parse", "HEAD").trim();
  return collectHistory({
    repoDir: repo.dir,
    config,
    lock: { name: "stable", kind: "tag", spec: "^v\\d+\\.\\d+\\.\\d+$", ref: "main", commit: head },
    committedAt: "2027-01-01T00:00:00Z",
    entities: [],
    workspaceOf: () => undefined,
  });
}

function buckets(repo: Repo) {
  const history = historyOf(repo);
  const membership = collectReleaseMembership(repo.dir, history.releases);
  const files = new Map([["src/checkout.ts", new Map([[feature.id, 10]])]]);
  const changeLog = history.commits.map((commit) => ({ ...commit, body: "", files: ["src/checkout.ts"] }));
  return buildFeatureChangelog({ history, features: [feature], files, changeLog, releaseMembership: membership });
}

function bucketShas(result: ReturnType<typeof buckets>, tag: string): Set<string> {
  const bucket = result.changelog.find((candidate) => candidate.tag === tag);
  return new Set((bucket?.groups ?? []).flatMap((group) => [...group.breaking, ...group.features, ...group.fixes, ...group.other].map((entry) => entry.sha)));
}

describe("git-ancestry release bucketing", () => {
  it("assigns a late-merged branch commit authored before v1.0.0 to v1.1.0", () => {
    const repo = makeRepo(repoRoot());
    // Branch commit authored BEFORE the v1.0.0 tag exists, merged into main afterwards.
    repo.commit("src/base.ts", "base", "feat: base", "2026-01-01T12:00:00Z");
    repo.run("checkout", "-q", "-b", "feature");
    const branchSha = repo.commit("src/checkout.ts", "feature work", "feat: checkout flow", "2026-01-02T12:00:00Z");
    repo.run("checkout", "-q", "main");
    repo.run("branch", "-q", "-D", "feature");
    repo.run("tag", "v1.0.0");
    // Mainline moves on; the branch lands only in the v1.1.0 window.
    repo.commit("src/other.ts", "other", "feat: unrelated mainline work", "2026-01-05T12:00:00Z");
    execFileSync("git", ["merge", "-q", "--no-ff", branchSha, "-m", "merge feature"], { cwd: repo.dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    repo.commit("src/checkout.ts", "more", "feat: polish checkout", "2026-01-06T12:00:00Z");
    repo.run("tag", "v1.1.0");
    repo.commit("src/checkout.ts", "post", "feat: post-release work", "2026-01-07T12:00:00Z");

    const result = buckets(repo);
    expect(bucketShas(result, "v1.1.0").has(branchSha)).toBe(true);
    expect(bucketShas(result, "v1.0.0").has(branchSha)).toBe(false);
    expect(result.changelog.some((bucket) => bucket.tag === "v1.1.0")).toBe(true);
    expect(result.changelog.some((bucket) => bucket.tag === "v1.0.0")).toBe(true);
  });

  it("keeps v2.0.0 intact when maintenance tag v1.0.1 is cut after it", () => {
    const repo = makeRepo(repoRoot());
    repo.commit("src/base.ts", "base", "feat: base", "2026-01-01T12:00:00Z");
    repo.run("tag", "v1.0.0");
    const trunkSha = repo.commit("src/checkout.ts", "trunk", "feat: trunk work for v2", "2026-01-03T12:00:00Z");
    repo.run("tag", "v2.0.0");
    // Maintenance branch off v1.0.0, tagged AFTER v2.0.0 exists.
    repo.run("checkout", "-q", "-b", "maint-1.0", "v1.0.0");
    const maintSha = repo.commit("src/hotfix.ts", "hotfix", "fix: backported hotfix", "2026-01-04T12:00:00Z");
    repo.run("tag", "v1.0.1");
    repo.run("checkout", "-q", "main");
    repo.commit("src/checkout.ts", "post", "feat: post-release work", "2026-01-05T12:00:00Z");

    const result = buckets(repo);
    const v2 = result.changelog.find((bucket) => bucket.tag === "v2.0.0");
    // v2.0.0 must neither be erased nor robbed of its trunk commits by the newer-dated
    // maintenance tag: ancestry, not tagging order, decides membership.
    expect(v2, "v2.0.0 bucket still exists").toBeDefined();
    expect(bucketShas(result, "v2.0.0").has(trunkSha)).toBe(true);
    expect(bucketShas(result, "v1.0.1").has(trunkSha), "trunk commits never land in the maintenance release").toBe(false);
    expect(bucketShas(result, "v2.0.0").has(maintSha)).toBe(false);
    void maintSha;
  });
});
