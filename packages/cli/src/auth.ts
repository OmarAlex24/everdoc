import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { EVERDOC_MARK } from "@everdoc/site";

/** Session cookie set by `POST <base>_auth/login`. */
export const SESSION_COOKIE = "everdoc_session";
/** How long a browser session lasts. */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Constant-time string check: compares SHA-256 digests, so neither content nor length leaks through timing. */
export function safeEqual(given: string, expected: string): boolean {
  return timingSafeEqual(sha256(given), sha256(expected));
}

export interface TokenAuth {
  /** True for `Authorization: Bearer <token>` with the right token. */
  bearer(header: string | undefined): boolean;
  /** True for a valid, unexpired session cookie in a `Cookie` header. */
  session(cookieHeader: string | undefined, now?: number): boolean;
  /** `Set-Cookie` value for a new session. */
  issue(options: { secure: boolean; path: string }, now?: number): string;
  /** `Set-Cookie` value that clears the session. */
  clear(options: { secure: boolean; path: string }): string;
}

/**
 * Bearer and browser-session auth for one shared token. Sessions are `<expiry>.<hmac>` cookies
 * signed with a key derived from the token, so they survive restarts, work across replicas
 * serving the same token, and all end when the token is rotated. The token itself never leaves
 * the server.
 */
export function createTokenAuth(token: string): TokenAuth {
  const key = createHmac("sha256", token).update("everdoc/session/v1").digest();
  const sign = (expiry: number) => createHmac("sha256", key).update(`v1.${expiry}`).digest("base64url");
  const attributes = (options: { secure: boolean; path: string }) => `Path=${options.path}; HttpOnly; SameSite=Lax${options.secure ? "; Secure" : ""}`;
  return {
    bearer(header) {
      const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
      return match ? safeEqual((match[1] as string).trim(), token) : false;
    },
    session(cookieHeader, now = Date.now()) {
      const value = parseCookies(cookieHeader)[SESSION_COOKIE];
      const match = value ? /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(value) : null;
      if (!match) return false;
      const expiry = Number(match[1]);
      return safeEqual(match[2] as string, sign(expiry)) && expiry * 1000 > now;
    },
    issue(options, now = Date.now()) {
      const expiry = Math.floor(now / 1000) + SESSION_TTL_SECONDS;
      return `${SESSION_COOKIE}=${expiry}.${sign(expiry)}; Max-Age=${SESSION_TTL_SECONDS}; ${attributes(options)}`;
    },
    clear(options) {
      return `${SESSION_COOKIE}=; Max-Age=0; ${attributes(options)}`;
    },
  };
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return out;
}

/** True when the client reached us over HTTPS (directly, or through a proxy that says so). */
export function isHttps(req: IncomingMessage): boolean {
  const forwarded = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim().toLowerCase();
  return forwarded === "https" || (req.socket as { encrypted?: boolean }).encrypted === true;
}

/** A same-site path to return to after login; anything else (absolute URLs, `//host`) falls back to `fallback`. */
export function safeNext(next: string | null | undefined, base: string, fallback: string): string {
  if (!next || !next.startsWith(base) || next.startsWith("//") || /[\\\r\n]/.test(next)) return fallback;
  return next;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The token sign-in page: self-contained (the site's own assets sit behind the same auth),
 * styled with the site's coss ui tokens, light and dark.
 */
export function loginPage(input: { title: string; action: string; next: string; error?: string }): string {
  const { title, action, next, error } = input;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>Sign in · ${escapeHtml(title)}</title>
<style>
:root{--background:#fafafa;--card:#fff;--foreground:#262626;--muted:#6b6b6b;--border:rgba(0,0,0,.08);--input:rgba(0,0,0,.1);--primary:#262626;--primary-foreground:#fafafa;--ring:#a3a3a3;--destructive:#b91c1c;--destructive-bg:rgba(239,68,68,.08)}
@media (prefers-color-scheme:dark){:root{--background:#0f0f10;--card:#161617;--foreground:#f5f5f5;--muted:#9a9a9a;--border:rgba(255,255,255,.07);--input:rgba(255,255,255,.1);--primary:#f5f5f5;--primary-foreground:#262626;--ring:#737373;--destructive:#f87171;--destructive-bg:rgba(239,68,68,.12)}}
*{box-sizing:border-box}
body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:var(--background);color:var(--foreground);font:14px/1.5 "Inter Variable",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:380px}
.card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:28px;box-shadow:0 1px 2px rgba(0,0,0,.05)}
.mark{display:flex;align-items:center;gap:8px;font-weight:600;font-size:13px;color:var(--muted);margin-bottom:20px}
.mark svg{width:16px;height:16px;color:var(--foreground)}
h1{margin:0 0 4px;font-size:20px;line-height:1.3;font-weight:650;letter-spacing:-.01em}
p{margin:0 0 20px;color:var(--muted)}
label{display:block;font-weight:500;margin-bottom:6px}
input{width:100%;height:36px;padding:0 12px;border:1px solid var(--input);border-radius:10px;background:transparent;color:inherit;font:13px ui-monospace,SFMono-Regular,Menlo,monospace;outline:none;box-shadow:0 1px 2px rgba(0,0,0,.04)}
input:focus-visible{border-color:var(--ring);box-shadow:0 0 0 3px color-mix(in srgb,var(--ring) 24%,transparent)}
button{margin-top:16px;width:100%;height:36px;border:0;border-radius:10px;background:var(--primary);color:var(--primary-foreground);font:inherit;font-weight:500;cursor:pointer}
button:hover{opacity:.9}
button:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.error{margin:0 0 16px;padding:8px 12px;border-radius:10px;background:var(--destructive-bg);color:var(--destructive);font-size:13px}
footer{margin-top:16px;text-align:center;color:var(--muted);font-size:12px}
</style>
</head>
<body>
<main>
<form class="card" method="post" action="${escapeHtml(action)}">
<div class="mark"><svg viewBox="0 0 32 32" aria-hidden="true">${EVERDOC_MARK}</svg>Everdoc</div>
<h1>${escapeHtml(title)}</h1>
<p>This atlas is private. Enter the access token to continue.</p>
${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ""}<label for="token">Access token</label>
<input id="token" name="token" type="password" autocomplete="current-password" autofocus required spellcheck="false">
<input type="hidden" name="next" value="${escapeHtml(next)}">
<button type="submit">Sign in</button>
</form>
<footer>The token is checked on the server and never stored in the browser.</footer>
</main>
</body>
</html>
`;
}
