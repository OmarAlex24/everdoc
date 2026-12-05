// A private smart-HTTP git server for tests: `git http-backend` behind HTTP Basic auth that only
// accepts `x-access-token:<token>` (what GitHub expects). Runs in its own process because the
// engine calls git synchronously, which would block a server living in the test process.
// Usage: node git-server.mjs <projectRoot> <token> <requestLog>. Prints the port on stdout.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const [projectRoot, token, requestLog] = process.argv.slice(2);
const expected = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

const server = createServer((req, res) => {
  const authorization = req.headers.authorization;
  appendFileSync(requestLog, `${JSON.stringify({ url: req.url ?? "", ...(authorization ? { authorization } : {}) })}\n`);
  if (authorization !== expected) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="private"' }).end("Unauthorized");
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: projectRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.replace(/^\?/, ""),
      REQUEST_METHOD: req.method ?? "GET",
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      REMOTE_USER: "x-access-token",
      REMOTE_ADDR: "127.0.0.1",
      ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) } : {}),
      ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
    },
  });
  req.pipe(child.stdin);
  let head = Buffer.alloc(0);
  let headersDone = false;
  child.stdout.on("data", (chunk) => {
    if (headersDone) {
      res.write(chunk);
      return;
    }
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    headersDone = true;
    let status = 200;
    for (const line of head.subarray(0, end).toString("utf8").split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else res.setHeader(name, value);
    }
    res.writeHead(status);
    res.write(head.subarray(end + 4));
  });
  child.on("close", () => res.end());
  child.on("error", () => res.writeHead(500).end());
});

server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`));
