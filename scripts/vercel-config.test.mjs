// scripts/vercel-config.test.mjs
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cfg = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
const headerFor = (source) => {
  const rule = cfg.headers.find((header) => header.source === source);
  return rule ? rule.headers.find((entry) => entry.key === "Cache-Control")?.value : undefined;
};

describe("vercel.json", () => {
  it("outputs the dist directory", () => expect(cfg.outputDirectory).toBe("dist"));

  it("pins functions to Tokyo, next to both Supabase databases (#775)", () => {
    // Both the production and staging databases are in ap-northeast-1. Keeping the
    // region here stops a dashboard change from silently moving /api/* back to iad1.
    expect(cfg.regions).toEqual(["hnd1"]);
  });

  it("disables Vercel Git auto-deploy so CI can gate releases", () => {
    expect(cfg.git.deploymentEnabled).toBe(false);
  });

  it("keeps the stable app entry fresh and recovers stale hashed URLs", () => {
    expect(headerFor("/app.js")).toContain("no-store");
    expect(cfg.rewrites).toContainEqual({ source: "/app.:hash.js", destination: "/app.js" });
    expect(cfg.rewrites).toContainEqual({ source: "/js/app.js", destination: "/app.js" });
  });

  it("keeps entry HTML always-revalidated but bfcache-eligible", () => {
    // no-store disables the browser back/forward cache, turning every
    // history.back() out of exam.html into a full cold reload of the SPA.
    // no-cache + must-revalidate still forces a server revalidation on every
    // load (never serves a stale shell) while allowing bfcache.
    // See docs/exam-close-ux-analysis.md (O1).
    for (const src of ["/", "/index.html"]) {
      expect(headerFor(src)).toContain("no-cache");
      expect(headerFor(src)).toContain("must-revalidate");
      expect(headerFor(src)).not.toContain("no-store");
      expect(headerFor(src)).not.toContain("immutable");
    }
    // /repair stays hard-uncacheable (recovery route, must never be reused)
    expect(headerFor("/repair")).toContain("no-store");
  });

  it("never caches the sign-in confirmation page, and keeps its Origin header (#787)", () => {
    expect(headerFor("/login-handoff")).toContain("no-store");
    // no-referrer can turn the Origin of a same-origin POST into "null", which the CSRF check rejects.
    const rule = cfg.headers.find((header) => header.source === "/login-handoff");
    expect(rule.headers.find((entry) => entry.key === "Referrer-Policy").value).toBe("same-origin");
    expect(headerFor("/login-handoff.(.*).js")).toContain("immutable");
  });

  it("caches content-hashed app JS immutably", () => {
    const value = headerFor("/app.(.*).js");
expect(value).toContain("public");
    expect(value).toContain("max-age=31536000");
    expect(value).toContain("immutable");
  });

  it("keeps stable CSS fresh and caches content-hashed CSS immutably", () => {
    expect(headerFor("/index.css")).toContain("no-store");
    expect(cfg.rewrites).toContainEqual({ source: "/index.:hash.css", destination: "/index.css" });
    const value = headerFor("/index.(.*).css");
expect(value).toContain("public");
    expect(value).toContain("max-age=31536000");
    expect(value).toContain("immutable");
  });

  it("keeps the Service Worker updateable", () => {
    expect(cfg.headers.some((header) => header.source === "/config.js")).toBe(false);
    const value = headerFor("/sw.js");
    expect(value).toContain("no-store");
    expect(value).not.toContain("immutable");
  });

  it("keeps the unhashed SW runtime updateable and hashed chunks immutable", () => {
    // js/pwa/* is imported by sw.js by fixed path, so it must revalidate.
    expect(headerFor("/js/pwa/(.*)\\.js")).toContain("no-cache");
    expect(headerFor("/js/pwa/(.*)\\.js")).not.toContain("immutable");
    // Lazy view modules ship as content-hashed chunks (scripts/bundle.mjs).
    expect(headerFor("/chunks/(.*)")).toContain("immutable");
    expect(headerFor("/version.json")).toContain("no-store");
  });
});
