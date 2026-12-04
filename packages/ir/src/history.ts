/** A commit summarized from git history. */
export interface CommitInfo {
  sha: string;
  subject: string;
  /** ISO-8601 commit date. */
  date: string;
  author?: string;
  /** Conventional-commit type, e.g. `feat`, `fix`. */
  type?: string;
  /** Conventional-commit scope, e.g. `server` in `feat(server): ...`. */
  scope?: string;
  breaking?: boolean;
  /** Pull request number referenced by the commit, if any. */
  pr?: number;
}

/** A release (tag) on a channel. */
export interface ReleaseInfo {
  tag: string;
  /** Channel name from the config, e.g. `stable`, `nightly`. */
  channel: string;
  commit: string;
  /** ISO-8601 date. */
  date: string;
  previousTag?: string;
  prerelease?: boolean;
  url?: string;
}

export interface History {
  /** Newest first. */
  releases: ReleaseInfo[];
  /** Commits since the previous release on this channel, newest first. */
  commits: CommitInfo[];
}
