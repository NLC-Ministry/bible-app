import { describe, expect, it, vi } from "vitest";
import { createServerTiming } from "../supabase/functions/nlc-data/server-timing.ts";

describe("nlc-data Server-Timing (#776)", () => {
  it("records auth, overlapping scope spans, query timings, and UTF-8 response bytes", async () => {
    let now = 10;
    const fetchImpl = vi.fn(async () => {
      now += 17;
      return new Response(null);
    });
    const timing = createServerTiming("https://database.example", new Set(["profiles"]), () => now, fetchImpl);
    const authDone = timing.startPhase("auth");
    const scope1Done = timing.startPhase("scope");
    now += 13;
    const scope2Done = timing.startPhase("scope");
    authDone();
    const url = "https://database.example/rest/v1/profiles?id=eq.private";
    await timing.fetch(url, { headers: { Authorization: "private" } });
    scope1Done();
    now += 4;
    scope2Done();
    expect(fetchImpl).toHaveBeenCalledWith(url, { headers: { Authorization: "private" } });
    expect(timing.header(new TextEncoder().encode('{"text":"測"}').byteLength))
      .toBe('edge;dur=34.0, auth;dur=13.0, scope;dur=34.0, q0;dur=17.0;desc="profiles", resp;desc="14"');
  });

  it("times failed queries without copying filter values or unrecognized targets into the header", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async () => {
      now += 5;
      throw new Error("private");
    });
    const timing = createServerTiming("https://database.example", new Set(["profiles"]), () => now, fetchImpl);
    await expect(timing.fetch("https://database.example/rest/v1/private?name=secret")).rejects.toThrow("private");
    await expect(timing.fetch("https://other.example/rest/v1/profiles")).rejects.toThrow("private");
    expect(timing.header(20)).toBe('edge;dur=10.0, q0;dur=5.0, resp;desc="20"');
  });

  it.each([
    ["not a database URL", "https://database.example/rest/v1/profiles"],
    ["https://database.example", "/rest/v1/profiles"],
    ["not a database URL", "not a fetch URL"]
  ])("leaves fetch and response timing available for database %s and input %s", async (databaseUrl, input) => {
    let now = 0;
    const response = new Response(null, { status: 204 });
    const fetchImpl = vi.fn(async () => {
      now += 5;
      return response;
    });
    const timing = createServerTiming(databaseUrl, new Set(["profiles"]), () => now, fetchImpl);
    const init = { method: "GET" };
    await expect(timing.fetch(input, init)).resolves.toBe(response);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(input, init);
    expect(timing.header(0)).toBe('edge;dur=5.0, resp;desc="0"');
  });

  it("never blocks a request when the database URL or the request target cannot be parsed", async () => {
    const fetchImpl = vi.fn(async () => new Response(null));
    const broken = createServerTiming("not a url", new Set(["profiles"]), () => 0, fetchImpl);
    await broken.fetch("https://database.example/rest/v1/profiles");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(broken.header(0)).toBe('edge;dur=0.0, resp;desc="0"');

    const timing = createServerTiming("https://database.example", new Set(["profiles"]), () => 0, fetchImpl);
    await timing.fetch("relative/path", {});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(timing.header(0)).toBe('edge;dur=0.0, resp;desc="0"');
  });
});
