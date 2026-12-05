import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface PrivateGitServer {
  /** `http://127.0.0.1:<port>`. */
  origin: string;
  /** Every request URL and Authorization header the server received so far. */
  requests(): Array<{ url: string; authorization?: string }>;
  close(): Promise<void>;
}

const SCRIPT = fileURLToPath(new URL("./git-server.mjs", import.meta.url));

/**
 * Starts `git-server.mjs` (a private smart-HTTP git server that only accepts the token as
 * `x-access-token` Basic auth) in a child process and resolves once it listens.
 */
export function startPrivateGitServer(projectRoot: string, token: string, requestLog: string): Promise<PrivateGitServer> {
  writeFileSync(requestLog, "");
  const child = spawn(process.execPath, [SCRIPT, projectRoot, token, requestLog], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", (chunk: Buffer) => {
      const port = Number.parseInt(chunk.toString(), 10);
      resolve({
        origin: `http://127.0.0.1:${port}`,
        requests: () => (existsSync(requestLog) ? readFileSync(requestLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { url: string; authorization?: string }) : []),
        close: () =>
          new Promise((done) => {
            child.once("exit", () => done());
            child.kill();
          }),
      });
    });
  });
}
