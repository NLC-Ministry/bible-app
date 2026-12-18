import { describe, expect, it, vi } from "vitest";
import { handleBootPerf } from "../server/perf/handler.mjs";

const env = { SUPABASE_URL: "https://database.example", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_test" };
const site = "https://app.example";
const sample = {
  kind: "boot", logged_in: true, snapshot_hit: false, device: "ios", standalone: false,
  build_id: "20261218090000", effective_type: null, first_tab_ms: 340
};

function request(body = JSON.stringify(sample), headers = { Origin: site }, method = "POST") {
  return new Request(site + "/api/perf/boot", { method, headers, body: method === "POST" ? body : undefined });
}

describe("POST /api/perf/boot (#776)", () => {
  it("forwards only the whitelisted event fields to the service-role RPC", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const req = request(JSON.stringify({ ...sample, user_id: "private", token: "private", duration_ms: 17 }),
      { Origin: site, Cookie: "session=private", "User-Agent": "private" });
    const response = await handleBootPerf(req, { env, fetchImpl });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://database.example/rest/v1/rpc/app_boot_perf_record");
    expect(options.headers).toEqual({ apikey: "sb_secret_test", "Content-Type": "application/json", Accept: "application/json" });
    expect(JSON.parse(options.body)).toEqual({
      p_sample: { ...sample, first_paint_ms: null, session_check_ms: null, login_ready_ms: null, data_ready_ms: null, snapshot_tab_ms: null }
    });
  });

  it("accepts same-origin Fetch Metadata when the Origin header is missing", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const response = await handleBootPerf(request(undefined, { "Sec-Fetch-Site": "same-origin" }), { env, fetchImpl });
    expect(response.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("forwards signed-out login readiness even when the first tab did not finish", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const data = { ...sample, logged_in: false, first_tab_ms: null, login_ready_ms: 0 };
    expect((await handleBootPerf(request(JSON.stringify(data)), { env, fetchImpl })).status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).p_sample).toMatchObject(data);
  });

  it("does not forward a login readiness measurement with a ranking sample", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const data = { ...sample, kind: "plan-ranking", duration_ms: 100, login_ready_ms: 45 };
    await handleBootPerf(request(JSON.stringify(data)), { env, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).p_sample).not.toHaveProperty("login_ready_ms");
  });

  it.each([
    ["different origin", () => request(undefined, { Origin: "https://other.example", "Sec-Fetch-Site": "same-origin" })],
    ["different scheme", () => request(undefined, { Origin: "http://app.example" })],
    ["missing origin and metadata", () => request(undefined, {})],
    ["cross-site metadata", () => request(undefined, { Origin: site, "Sec-Fetch-Site": "cross-site" })],
    ["GET", () => request(undefined, undefined, "GET")],
    ["oversized UTF-8 body with no Content-Length", () => request(JSON.stringify({ ...sample, padding: "測".repeat(700) }))],
    ["oversized body with short Content-Length", () => request(JSON.stringify({ ...sample, padding: "x".repeat(2100) }),
      { Origin: site, "Content-Length": "100" })],
    ["invalid JSON", () => request("{")],
    ["invalid duration", () => request(JSON.stringify({ ...sample, first_tab_ms: 120001 }))],
    ["out-of-range login readiness", () => request(JSON.stringify({ ...sample, login_ready_ms: 120001 }))],
    ["fractional login readiness", () => request(JSON.stringify({ ...sample, login_ready_ms: 10.5 }))],
    ["signed-out boot with neither a ready login nor a first tab", () => request(JSON.stringify({ ...sample, logged_in: false, first_tab_ms: null }))],
    ["signed-in boot with no first tab", () => request(JSON.stringify({ ...sample, first_tab_ms: null, login_ready_ms: 12 }))],
    ["invalid enum", () => request(JSON.stringify({ ...sample, device: "unknown" }))],
    ["unbounded build label", () => request(JSON.stringify({ ...sample, build_id: "private" }))]
  ])("discards %s and returns 204", async (_, makeRequest) => {
    const fetchImpl = vi.fn();
    expect((await handleBootPerf(makeRequest(), { env, fetchImpl })).status).toBe(204);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 204 on missing configuration or RPC failure", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("unreachable"); });
    expect((await handleBootPerf(request(), { env: {}, fetchImpl })).status).toBe(204);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await handleBootPerf(request(), { env, fetchImpl })).status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
