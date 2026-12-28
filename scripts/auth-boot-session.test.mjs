// #738：開機查登入狀態＋舊使用者悄悄升級。
// - 每次 GET /api/auth/session 都要帶 x-nlc-auth: 1（CSRF 檢查，見 server/auth/handlers.mjs）。
// - 舊 Logto token 用舊路徑續期一次；成功就設「這個分頁導過了」標記，再整頁導去 /api/auth/login。
// - 會員狀態和短效票同時問；票 503（新登入還沒開）就走舊路徑。
// - 舊 token 不在開機清（等第一次用票同步成功，見 auth-app-session.test.mjs）。
import { describe, expect, it, vi } from "vitest";
import { AUTH_LOGOUT_PENDING_KEY } from "../js/auth/app-ticket.mjs";
import { BOOT_ACTIONS } from "../js/auth/boot-state.mjs";
import {
  AUTH_SESSION_URL,
  BOOT_AUTH_TIMEOUT_MS,
  LEGACY_TOKEN_KEYS,
  NEW_LOGIN_OFF_KEY,
  NEW_LOGIN_OFF_TTL_MS,
  SILENT_UPGRADE_GUARD_KEY,
  SILENT_UPGRADE_MARKER_KEY,
  attemptSilentUpgrade,
  clearLegacyTokens,
  clearSilentUpgradeMarker,
  fetchAuthSession,
  hasLegacyTokens,
  isSilentUpgradeBlocked,
  recordSilentUpgradeError,
  recordSilentUpgradeStart,
  refreshLegacyOnce,
  resolveBootAction,
  silentUpgradeBackoffMs
} from "../js/auth/boot-session.mjs";

function memoryStorage(entries = {}) {
  const store = new Map(Object.entries(entries));
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    has: (key) => store.has(key),
    keys: () => [...store.keys()]
  };
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" }
});

const legacyStorage = (extra = {}) => memoryStorage({
  nlc_access_token: "at",
  nlc_id_token: "it",
  nlc_refresh_token: "rt",
  nlc_token_expires_at: "123",
  nlc_supabase_access_token: "sat",
  // 不是憑證的東西要留著
  offline_trusted_identity: "{}",
  selected_plan_key: "plan-1",
  ...extra
});

const fakeAuth = (result) => ({ refreshTokens: vi.fn(async () => result) });
const LOCATION = { pathname: "/read", search: "?book=JHN", hash: "" };

describe("fetchAuthSession", () => {
  it("帶 x-nlc-auth: 1、同站 cookie、不快取", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ state: "signed_out" }));
    await fetchAuthSession({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(AUTH_SESSION_URL);
    expect(AUTH_SESSION_URL).toBe("/api/auth/session");
    expect(new Headers(init.headers).get("x-nlc-auth")).toBe("1");
    expect(init.credentials).toBe("same-origin");
    expect(init.cache).toBe("no-store");
    expect(init.method || "GET").toBe("GET");
  });

  it("200：回傳 ok 與伺服器的欄位", async () => {
    const body = {
      state: "signed_in",
      block: null,
      profile_id: "p1",
      member_checked_at: "2026-12-02T00:00:00Z",
      idle_expires_at: "2026-12-16T00:00:00Z",
      absolute_expires_at: "2027-03-02T00:00:00Z"
    };
    const result = await fetchAuthSession({ fetchImpl: async () => jsonResponse(body) });
    expect(result).toEqual({ ok: true, ...body });
  });

  it.each([500, 502, 503])("%i：伺服器故障，不是登出", async (status) => {
    const result = await fetchAuthSession({ fetchImpl: async () => jsonResponse({ error: "x" }, status) });
    expect(result).toEqual({ ok: false, reason: "server", status });
  });

  it("403（標頭被擋）也不當成登出", async () => {
    const result = await fetchAuthSession({ fetchImpl: async () => jsonResponse({ error: "forbidden" }, 403) });
    expect(result.ok).toBe(false);
  });

  it("503 auth_not_configured：/api/auth 還沒設定（不是故障）", async () => {
    const result = await fetchAuthSession({ fetchImpl: async () => jsonResponse({ error: "auth_not_configured" }, 503) });
    expect(result).toEqual({ ok: false, reason: "not_configured", status: 503 });
  });

  it("503 其他原因（session 存放處連不上）：伺服器故障", async () => {
    const result = await fetchAuthSession({ fetchImpl: async () => jsonResponse({ error: "session_store_unavailable" }, 503) });
    expect(result).toEqual({ ok: false, reason: "server", status: 503 });
  });

  it("404：/api/auth 不存在（本機開發）", async () => {
    const result = await fetchAuthSession({ fetchImpl: async () => new Response("nope", { status: 404 }) });
    expect(result).toEqual({ ok: false, reason: "missing", status: 404 });
  });

  it("網路錯誤", async () => {
    const result = await fetchAuthSession({ fetchImpl: async () => { throw new TypeError("Failed to fetch"); } });
    expect(result).toEqual({ ok: false, reason: "network" });
  });

  it("回應不是 JSON 或沒有 state：當伺服器故障", async () => {
    const notJson = await fetchAuthSession({ fetchImpl: async () => new Response("<html>", { status: 200 }) });
    expect(notJson.ok).toBe(false);
    const noState = await fetchAuthSession({ fetchImpl: async () => jsonResponse({}) });
    expect(noState.ok).toBe(false);
  });

  it("等太久就放棄（當網路錯誤），不讓開機卡住", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }));
      const pending = fetchAuthSession({ fetchImpl, timeoutMs: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toEqual({ ok: false, reason: "network" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("舊 token", () => {
  it("有 refresh token 或 access token 就算有舊 token", () => {
    expect(hasLegacyTokens(memoryStorage({ nlc_refresh_token: "rt" }))).toBe(true);
    expect(hasLegacyTokens(memoryStorage({ nlc_access_token: "at" }))).toBe(true);
    expect(hasLegacyTokens(memoryStorage({ selected_plan_key: "x" }))).toBe(false);
    expect(hasLegacyTokens(null)).toBe(false);
  });

  it("清掉的是舊 Logto 登入憑證，不動會員資料快取、閱讀資料與身分快照", () => {
    const storage = legacyStorage();
    clearLegacyTokens(storage);
    for (const key of LEGACY_TOKEN_KEYS) expect(storage.has(key)).toBe(false);
    expect(LEGACY_TOKEN_KEYS).toEqual(["nlc_access_token", "nlc_id_token", "nlc_refresh_token", "nlc_token_expires_at"]);
    expect(storage.keys().sort()).toEqual(["nlc_supabase_access_token", "offline_trusted_identity", "selected_plan_key"]);
  });

  it("refreshLegacyOnce：沿用 auth.refreshTokens 的 true／false／null", async () => {
    expect(await refreshLegacyOnce(fakeAuth(true))).toBe("ok");
    expect(await refreshLegacyOnce(fakeAuth(false))).toBe("rejected");
    expect(await refreshLegacyOnce(fakeAuth(null))).toBe("unreachable");
    expect(await refreshLegacyOnce({ refreshTokens: async () => { throw new Error("boom"); } })).toBe("unreachable");
    expect(await refreshLegacyOnce(null)).toBe("unreachable");
  });

  it("refreshLegacyOnce 只續一次", async () => {
    const auth = fakeAuth(null);
    await refreshLegacyOnce(auth);
    expect(auth.refreshTokens).toHaveBeenCalledTimes(1);
  });
});

describe("attemptSilentUpgrade", () => {
  it("續期成功：先設分頁標記，再整頁導去 /api/auth/login?returnTo=目前頁面", async () => {
    const sessionStorage = memoryStorage();
    const localStorage = memoryStorage();
    const order = [];
    const navigate = vi.fn((url) => order.push([
      "navigate", url, sessionStorage.getItem(SILENT_UPGRADE_GUARD_KEY), localStorage.getItem(SILENT_UPGRADE_MARKER_KEY)
    ]));
    const result = await attemptSilentUpgrade({
      auth: fakeAuth(true), localStorage, sessionStorage, location: LOCATION, navigate
    });
    expect(result.action).toBe(BOOT_ACTIONS.SILENT_UPGRADE);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(order[0][1]).toBe(`/api/auth/login?returnTo=${encodeURIComponent("/read?book=JHN")}&from=silent_upgrade`);
    expect(order[0][2]).toBeTruthy();
    // 跨分頁、跨冷啟動的退避標記也在導向前寫好
    expect(JSON.parse(order[0][3])).toMatchObject({ attempt: 1 });
  });

  it("導向前清掉「登出待完成」：手上的舊 token 是登出之後才登入的，升級後的新 session 不能被補送的登出撤銷", async () => {
    const localStorage = memoryStorage({ [AUTH_LOGOUT_PENDING_KEY]: "1" });
    await attemptSilentUpgrade({
      auth: fakeAuth(true), localStorage, sessionStorage: memoryStorage(), location: LOCATION, navigate: vi.fn()
    });
    expect(localStorage.has(AUTH_LOGOUT_PENDING_KEY)).toBe(false);
  });

  it("上次升級失敗、還在退避時間內（別的分頁、PWA 冷啟動也一樣）：不續期、不導", async () => {
    const now = 1_000_000;
    const localStorage = memoryStorage();
    recordSilentUpgradeStart(localStorage, now);
    const auth = fakeAuth(true);
    const navigate = vi.fn();
    const result = await attemptSilentUpgrade({
      auth, localStorage, sessionStorage: memoryStorage(), location: LOCATION, navigate, now: now + 10 * 60 * 1000
    });
    expect(result.action).toBe(BOOT_ACTIONS.LEGACY);
    expect(auth.refreshTokens).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("退避時間過了：再試一次，下次要等更久", async () => {
    const now = 1_000_000;
    const localStorage = memoryStorage();
    recordSilentUpgradeStart(localStorage, now);
    const later = now + silentUpgradeBackoffMs(1) + 1;
    const navigate = vi.fn();
    await attemptSilentUpgrade({
      auth: fakeAuth(true), localStorage, sessionStorage: memoryStorage(), location: LOCATION, navigate, now: later
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    const marker = JSON.parse(localStorage.getItem(SILENT_UPGRADE_MARKER_KEY));
    expect(marker.attempt).toBe(2);
    expect(marker.retryAfter).toBe(later + silentUpgradeBackoffMs(2));
  });

  it("退避標記寫不進 localStorage：不導向（每次冷啟動都會再導）", async () => {
    const localStorage = { getItem: () => null, setItem: () => { throw new Error("QuotaExceeded"); }, removeItem() {} };
    const navigate = vi.fn();
    const result = await attemptSilentUpgrade({
      auth: fakeAuth(true), localStorage, sessionStorage: memoryStorage(), location: LOCATION, navigate
    });
    expect(result.action).toBe(BOOT_ACTIONS.LEGACY);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("續期被拒：登入卡，不導向", async () => {
    const navigate = vi.fn();
    const result = await attemptSilentUpgrade({
      auth: fakeAuth(false), localStorage: memoryStorage(), sessionStorage: memoryStorage(), location: LOCATION, navigate
    });
    expect(result.action).toBe(BOOT_ACTIONS.LOGIN_CARD);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("連不上 Logto：舊路徑（離線讀），不導向", async () => {
    const navigate = vi.fn();
    const result = await attemptSilentUpgrade({
      auth: fakeAuth(null), localStorage: memoryStorage(), sessionStorage: memoryStorage(), location: LOCATION, navigate
    });
    expect(result.action).toBe(BOOT_ACTIONS.LEGACY);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("這個分頁已經導過：不再續期、不再導，交給舊路徑", async () => {
    const auth = fakeAuth(true);
    const navigate = vi.fn();
    const result = await attemptSilentUpgrade({
      auth, sessionStorage: memoryStorage({ [SILENT_UPGRADE_GUARD_KEY]: "1" }), location: LOCATION, navigate
    });
    expect(result.action).toBe(BOOT_ACTIONS.LEGACY);
    expect(auth.refreshTokens).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("標記寫不進去（例如儲存空間被擋）：不導向，免得無限導", async () => {
    const sessionStorage = { getItem: () => null, setItem: () => { throw new Error("QuotaExceeded"); } };
    const navigate = vi.fn();
    const result = await attemptSilentUpgrade({
      auth: fakeAuth(true), localStorage: memoryStorage(), sessionStorage, location: LOCATION, navigate
    });
    expect(result.action).toBe(BOOT_ACTIONS.LEGACY);
    expect(navigate).not.toHaveBeenCalled();
  });
});

const TICKET = { ok: true, ticket: "t", profileId: "p1" };
const ticketClient = (result) => ({ getTicket: vi.fn(async () => result) });

describe("resolveBootAction：整段開機流程", () => {
  const run = (overrides = {}) => {
    const deps = {
      online: true,
      fetchImpl: vi.fn(async () => jsonResponse({ state: "signed_out" })),
      ticketClient: ticketClient({ ok: false, reason: "signed_out" }),
      auth: fakeAuth(true),
      localStorage: legacyStorage(),
      sessionStorage: memoryStorage(),
      location: LOCATION,
      navigate: vi.fn(),
      ...overrides
    };
    return { deps, result: resolveBootAction(deps) };
  };

  it("舊使用者第一次開新版：續期一次 → 悄悄導去登入；舊 token 先留著", async () => {
    const { deps, result } = run();
    expect((await result).action).toBe(BOOT_ACTIONS.SILENT_UPGRADE);
    expect(deps.auth.refreshTokens).toHaveBeenCalledTimes(1);
    expect(deps.navigate).toHaveBeenCalledWith(`/api/auth/login?returnTo=${encodeURIComponent("/read?book=JHN")}&from=silent_upgrade`);
    expect(deps.localStorage.has("nlc_refresh_token")).toBe(true);
  });

  it("會員狀態和票同時問", async () => {
    let releaseSession;
    const fetchImpl = vi.fn(() => new Promise((resolve) => { releaseSession = resolve; }));
    const tickets = ticketClient({ ok: false, reason: "not_configured" });
    const { result } = run({ fetchImpl, ticketClient: tickets });
    await Promise.resolve();
    expect(tickets.getTicket).toHaveBeenCalledTimes(1);
    releaseSession(jsonResponse({ state: "signed_out" }));
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("新登入還沒開（票 503）：舊路徑，不續期、不導向", async () => {
    const { deps, result } = run({ ticketClient: ticketClient({ ok: false, reason: "not_configured" }) });
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
    expect(deps.auth.refreshTokens).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
  });

  it("導回來後 signed_in：進 App 用短效票，舊 token 還在（同步成功才清）", async () => {
    const { deps, result } = run({
      fetchImpl: vi.fn(async () => jsonResponse({ state: "signed_in", block: null, profile_id: "p1" })),
      ticketClient: ticketClient(TICKET),
      sessionStorage: memoryStorage({ [SILENT_UPGRADE_GUARD_KEY]: "1" })
    });
    expect(await result).toMatchObject({ action: BOOT_ACTIONS.ENTER_APP, useAppSession: true, profileId: "p1" });
    expect(deps.auth.refreshTokens).not.toHaveBeenCalled();
    expect(hasLegacyTokens(deps.localStorage)).toBe(true);
  });

  it("導回來還是 signed_out：不再導，交給舊路徑", async () => {
    const { deps, result } = run({ sessionStorage: memoryStorage({ [SILENT_UPGRADE_GUARD_KEY]: "1" }) });
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
    expect(deps.navigate).not.toHaveBeenCalled();
  });

  it("needs_registration：註冊卡，不續期", async () => {
    const { deps, result } = run({
      fetchImpl: async () => jsonResponse({ state: "needs_registration", block: { reason: "member_not_registered" } }),
      ticketClient: ticketClient(TICKET)
    });
    expect((await result).action).toBe(BOOT_ACTIONS.REGISTRATION_CARD);
    expect(deps.auth.refreshTokens).not.toHaveBeenCalled();
  });

  it("離線、有舊 token：不查伺服器、不要票、不續期，交給舊路徑", async () => {
    const { deps, result } = run({ online: false });
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
    expect(deps.fetchImpl).not.toHaveBeenCalled();
    expect(deps.ticketClient.getTicket).not.toHaveBeenCalled();
    expect(deps.auth.refreshTokens).not.toHaveBeenCalled();
  });

  it("離線、沒有舊 token、這台用過新登入：離線模式", async () => {
    const { result } = run({ online: false, localStorage: memoryStorage(), wasOnAppSession: true });
    expect((await result).action).toBe(BOOT_ACTIONS.OFFLINE);
  });

  it("離線、沒有舊 token、沒用過新登入：舊路徑（它自己處理離線）", async () => {
    const { result } = run({ online: false, localStorage: memoryStorage() });
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("伺服器 503：不續期、不導向、不清 token、不是登入卡", async () => {
    const { deps, result } = run({ fetchImpl: async () => jsonResponse({ error: "session_store_unavailable" }, 503) });
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
    expect(deps.auth.refreshTokens).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
    expect(hasLegacyTokens(deps.localStorage)).toBe(true);
  });

  it("伺服器 503、沒有舊 token、這台用過新登入：離線模式", async () => {
    const { result } = run({
      localStorage: memoryStorage(),
      wasOnAppSession: true,
      fetchImpl: async () => jsonResponse({ error: "session_store_unavailable" }, 503)
    });
    expect((await result).action).toBe(BOOT_ACTIONS.OFFLINE);
  });

  it("伺服器 503、沒有舊 token、沒用過新登入（新會友、登出過）：舊路徑，按得到登入", async () => {
    const { result } = run({
      localStorage: memoryStorage(),
      fetchImpl: async () => jsonResponse({ error: "session_store_unavailable" }, 503),
      ticketClient: ticketClient({ ok: false, reason: "unavailable" })
    });
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("新使用者（沒有舊 token）signed_out、新登入已開：登入卡，不續期", async () => {
    const { deps, result } = run({ localStorage: memoryStorage() });
    expect(await result).toMatchObject({ action: BOOT_ACTIONS.LOGIN_CARD, loginAvailable: true });
    expect(deps.auth.refreshTokens).not.toHaveBeenCalled();
  });

  it("要票時丟例外：當成暫時拿不到", async () => {
    const { result } = run({
      fetchImpl: vi.fn(async () => jsonResponse({ state: "signed_in", profile_id: "p1" })),
      ticketClient: { getTicket: vi.fn(async () => { throw new Error("boom"); }) }
    });
    expect((await result).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("舊 token 續期被拒：登入卡", async () => {
    const { deps, result } = run({ auth: fakeAuth(false) });
    expect((await result).action).toBe(BOOT_ACTIONS.LOGIN_CARD);
    expect(deps.navigate).not.toHaveBeenCalled();
  });
});

describe("resolveBootAction：開機最多等 BOOT_AUTH_TIMEOUT_MS、記住新登入沒開", () => {
  const base = (overrides = {}) => ({
    online: true,
    fetchImpl: vi.fn(async () => jsonResponse({ state: "signed_out" })),
    ticketClient: ticketClient({ ok: false, reason: "signed_out" }),
    auth: fakeAuth(true),
    localStorage: memoryStorage(),
    sessionStorage: memoryStorage(),
    location: LOCATION,
    navigate: vi.fn(),
    ...overrides
  });

  it("要票也用開機的等待時間", async () => {
    const deps = base();
    await resolveBootAction(deps);
    expect(deps.ticketClient.getTicket).toHaveBeenCalledWith({ timeoutMs: BOOT_AUTH_TIMEOUT_MS });
  });

  it("/api/auth 503 auth_not_configured：舊路徑、記下來，之後開機不再問伺服器", async () => {
    const now = 5_000_000;
    const deps = base({ fetchImpl: vi.fn(async () => jsonResponse({ error: "auth_not_configured" }, 503)), now });
    expect((await resolveBootAction(deps)).action).toBe(BOOT_ACTIONS.LEGACY);
    expect(JSON.parse(deps.localStorage.getItem(NEW_LOGIN_OFF_KEY)).until).toBe(now + NEW_LOGIN_OFF_TTL_MS);

    const again = base({ localStorage: deps.localStorage, now: now + 60 * 1000 });
    const result = await resolveBootAction(again);
    expect(result).toMatchObject({ action: BOOT_ACTIONS.LEGACY, cached: true });
    expect(again.fetchImpl).not.toHaveBeenCalled();
    expect(again.ticketClient.getTicket).not.toHaveBeenCalled();
  });

  it("票 503 ticket_not_configured 也記；過了 TTL 再問一次", async () => {
    const now = 5_000_000;
    const deps = base({ ticketClient: ticketClient({ ok: false, reason: "not_configured" }), now });
    await resolveBootAction(deps);
    const later = base({ localStorage: deps.localStorage, now: now + NEW_LOGIN_OFF_TTL_MS + 1 });
    await resolveBootAction(later);
    expect(later.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("新登入開了（伺服器有答案）：清掉記錄", async () => {
    const now = 5_000_000;
    const localStorage = memoryStorage({ [NEW_LOGIN_OFF_KEY]: JSON.stringify({ until: now - 1 }) });
    await resolveBootAction(base({ localStorage, now }));
    expect(localStorage.has(NEW_LOGIN_OFF_KEY)).toBe(false);
  });

  it("暫時連不上不記（不是新登入沒開）", async () => {
    const deps = base({ fetchImpl: vi.fn(async () => jsonResponse({ error: "boom" }, 500)) });
    await resolveBootAction(deps);
    expect(deps.localStorage.has(NEW_LOGIN_OFF_KEY)).toBe(false);
  });
});

describe("resolveBootAction：登出沒撤銷成功（pendingLogout）", () => {
  it("伺服器還說 signed_in、也拿得到票：不進 App，顯示登入卡", async () => {
    const result = await resolveBootAction({
      online: true,
      fetchImpl: async () => jsonResponse({ state: "signed_in", profile_id: "p1" }),
      ticketClient: ticketClient(TICKET),
      auth: fakeAuth(true),
      localStorage: memoryStorage(),
      sessionStorage: memoryStorage(),
      location: LOCATION,
      navigate: vi.fn(),
      pendingLogout: true
    });
    expect(result.action).toBe(BOOT_ACTIONS.LOGIN_CARD);
    expect(result.useAppSession).toBe(false);
  });

  it("記錄著新登入沒開也照樣問伺服器（不能靠快取跳過）", async () => {
    const now = 5_000_000;
    const fetchImpl = vi.fn(async () => jsonResponse({ state: "signed_in", profile_id: "p1" }));
    await resolveBootAction({
      online: true,
      fetchImpl,
      ticketClient: ticketClient(TICKET),
      localStorage: memoryStorage({ [NEW_LOGIN_OFF_KEY]: JSON.stringify({ until: now + 1000 }) }),
      sessionStorage: memoryStorage(),
      location: LOCATION,
      navigate: vi.fn(),
      pendingLogout: true,
      now
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("悄悄升級的退避標記", () => {
  it("退避 1 小時、6 小時、24 小時，之後都 72 小時", () => {
    const hour = 60 * 60 * 1000;
    expect([1, 2, 3, 4, 9].map(silentUpgradeBackoffMs)).toEqual([hour, 6 * hour, 24 * hour, 72 * hour, 72 * hour]);
  });

  it("記下回呼的錯誤代碼；清掉後不再擋", () => {
    const storage = memoryStorage();
    recordSilentUpgradeStart(storage, 100);
    recordSilentUpgradeError(storage, "account_unresolved");
    expect(JSON.parse(storage.getItem(SILENT_UPGRADE_MARKER_KEY)).lastError).toBe("account_unresolved");
    expect(isSilentUpgradeBlocked(storage, 101)).toBe(true);
    clearSilentUpgradeMarker(storage);
    expect(isSilentUpgradeBlocked(storage, 101)).toBe(false);
  });

  it("沒有標記時不記錯誤（不是升級造成的）", () => {
    const storage = memoryStorage();
    recordSilentUpgradeError(storage, "account_unresolved");
    expect(storage.has(SILENT_UPGRADE_MARKER_KEY)).toBe(false);
  });
});
