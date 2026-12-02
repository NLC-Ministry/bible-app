// #738：前端向 /api/auth/token 拿短效票——只放記憶體、到期前換、同一頁共用一個請求；
// 401 才算登出，503 ticket_not_configured／端點不存在＝新登入還沒開（退回舊路徑），其他都是暫時拿不到。
import { describe, expect, it, vi } from "vitest";
import {
  AUTH_LOGOUT_URL,
  AUTH_TOKEN_URL,
  RENEW_BEFORE_MS,
  createAppTicketClient,
  postAuthLogout
} from "../js/auth/app-ticket.mjs";

const NOW = Date.parse("2026-12-02T10:00:00Z");
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" }
});
const ticketBody = (ticket, minutes = 10) => ({
  ticket,
  token_type: "Bearer",
  expires_in: minutes * 60,
  expires_at: new Date(NOW + minutes * 60 * 1000).toISOString(),
  profile_id: "11111111-1111-4111-8111-111111111111"
});

function setup(responses) {
  let clock = NOW;
  const queue = [...responses];
  const fetchImpl = vi.fn(async () => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  });
  const client = createAppTicketClient({ fetchImpl, now: () => clock });
  return { client, fetchImpl, advance: (ms) => { clock += ms; } };
}

describe("createAppTicketClient", () => {
  it("POST /api/auth/token，帶 x-nlc-auth: 1 與同站 cookie", async () => {
    const { client, fetchImpl } = setup([jsonResponse(ticketBody("t1"))]);
    const result = await client.getTicket();
    expect(result).toMatchObject({ ok: true, ticket: "t1", profileId: "11111111-1111-4111-8111-111111111111" });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(AUTH_TOKEN_URL);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("x-nlc-auth")).toBe("1");
    expect(init.credentials).toBe("same-origin");
    expect(init.cache).toBe("no-store");
  });

  it("票還新鮮就不再要；剩不到一分鐘就換新的", async () => {
    const { client, fetchImpl, advance } = setup([jsonResponse(ticketBody("t1")), jsonResponse(ticketBody("t2"))]);
    await client.getTicket();
    advance(10 * 60 * 1000 - RENEW_BEFORE_MS - 1000);
    expect((await client.getTicket()).ticket).toBe("t1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    advance(2000);
    expect((await client.getTicket()).ticket).toBe("t2");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("同時要票的人共用一個請求", async () => {
    let release;
    const { client, fetchImpl } = setup([() => new Promise((resolve) => { release = resolve; })]);
    const a = client.getTicket();
    const b = client.getTicket();
    const c = client.getTicket({ force: true });
    release(jsonResponse(ticketBody("t1")));
    expect((await a).ticket).toBe("t1");
    expect((await b).ticket).toBe("t1");
    expect((await c).ticket).toBe("t1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("force：Edge Function 拒絕了手上的票，一定換一張", async () => {
    const { client, fetchImpl } = setup([jsonResponse(ticketBody("t1")), jsonResponse(ticketBody("t2"))]);
    await client.getTicket();
    expect((await client.getTicket({ force: true })).ticket).toBe("t2");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("401：signed_out，丟掉手上的票", async () => {
    const { client } = setup([jsonResponse(ticketBody("t1")), jsonResponse({ state: "signed_out" }, 401)]);
    await client.getTicket();
    expect(await client.getTicket({ force: true })).toEqual({ ok: false, reason: "signed_out" });
    expect(client.peek()).toBeNull();
  });

  it.each([
    ["503 ticket_not_configured", jsonResponse({ error: "ticket_not_configured" }, 503)],
    ["404（本機開發沒有 /api）", new Response("not found", { status: 404 })],
    ["405", new Response("", { status: 405 })]
  ])("%s：not_configured", async (_label, response) => {
    const { client } = setup([response]);
    expect(await client.getTicket()).toEqual({ ok: false, reason: "not_configured" });
  });

  it.each([
    ["503 session_store_unavailable", () => jsonResponse({ error: "session_store_unavailable" }, 503)],
    ["500", () => jsonResponse({}, 500)],
    ["403", () => jsonResponse({ error: "forbidden" }, 403)],
    ["200 但沒有票", () => jsonResponse({})],
    ["網路錯誤", () => new TypeError("Failed to fetch")]
  ])("%s：unavailable，不是登出", async (_label, make) => {
    const value = make();
    const { client } = setup([value]);
    const result = await client.getTicket();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("unavailable");
  });

  it("沒有 expires_at 時用 expires_in", async () => {
    const { client, advance } = setup([jsonResponse({ ticket: "t1", expires_in: 600 })]);
    await client.getTicket();
    advance(8 * 60 * 1000);
    expect(client.peek()).toBe("t1");
    advance(2 * 60 * 1000);
    expect(client.peek()).toBeNull();
  });

  it("等太久就放棄（unavailable）", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }));
      const client = createAppTicketClient({ fetchImpl, timeoutMs: 1000 });
      const pending = client.getTicket();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toEqual({ ok: false, reason: "unavailable" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("postAuthLogout", () => {
  it("POST /api/auth/logout 帶標頭", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    expect(await postAuthLogout({ fetchImpl })).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(AUTH_LOGOUT_URL);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("x-nlc-auth")).toBe("1");
  });

  it("失敗不丟例外", async () => {
    expect(await postAuthLogout({ fetchImpl: async () => { throw new TypeError("offline"); } })).toBe(false);
    expect(await postAuthLogout({ fetchImpl: async () => jsonResponse({}, 503) })).toBe(false);
  });
});
