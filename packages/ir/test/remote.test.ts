import { describe, expect, it } from "vitest";
import { remoteWebUrl, repoWebUrl } from "../src/index.js";

describe("remoteWebUrl", () => {
  it("maps HTTPS, SCP-style SSH, ssh://, and git:// remotes to an HTTPS base", () => {
    expect(remoteWebUrl("https://github.com/acme/app.git/")).toBe("https://github.com/acme/app");
    expect(remoteWebUrl("git@github.com:acme/app.git")).toBe("https://github.com/acme/app");
    expect(remoteWebUrl("github.com:acme/app")).toBe("https://github.com/acme/app");
    expect(remoteWebUrl("ssh://git@gitlab.example.com:2222/group/sub/app.git")).toBe("https://gitlab.example.com/group/sub/app");
    expect(remoteWebUrl("git://git.example.org/app")).toBe("https://git.example.org/app");
  });

  it("drops credentials and returns nothing for names and local paths", () => {
    expect(remoteWebUrl("https://x-access-token:ghs_abc@github.com/acme/app")).toBe("https://github.com/acme/app");
    expect(remoteWebUrl("Acme")).toBeUndefined();
    expect(remoteWebUrl("acme/app")).toBeUndefined();
    expect(remoteWebUrl("/srv/git/app.git")).toBeUndefined();
    expect(remoteWebUrl("https://github.com")).toBeUndefined();
  });
});

describe("repoWebUrl", () => {
  it("honors privacy.stripSourceLinks", () => {
    expect(repoWebUrl({ repo: { url: "https://github.com/acme/app", name: "acme/app" } })).toBe("https://github.com/acme/app");
    expect(repoWebUrl({ repo: { url: "https://github.com/acme/app", name: "acme/app" }, privacy: { stripSourceLinks: true } })).toBeUndefined();
  });
});
