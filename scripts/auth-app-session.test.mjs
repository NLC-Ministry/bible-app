// @vitest-environment jsdom
// #738：auth.js 的新登入模式。這台裝置有新登入標記（nlc_app_session）時：
// - isLoggedIn() 為真；getValidAccessToken() 回 /api/auth/token 的短效票（只放記憶體）。
// - 啟用時就清掉舊的 Logto token（它可能是另一個帳號），之後一律不退回舊 token。
// - 伺服器說登出（401）→ 清標記、顯示登入卡，重新登入走新登入。
// - 新登入沒開（503 ticket_not_configured）→ 清標記、顯示登入卡，重新登入走舊登入。
// - 暫時拿不到票 → 跟舊路徑一樣丟 OFFLINE_AUTH_UNAVAILABLE（離線讀，不叫登入）。
// - 登入走 /api/auth/login；登出也撤銷伺服器的 session，撤銷不成功記下來下次開機補送。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_SESSION_KEY, AUTH_LOGOUT_PENDING_KEY } from "../js/auth/app-ticket.mjs";
import {
  NEW_LOGIN_OFF_KEY,
  SILENT_UPGRADE_GUARD_KEY,
  SILENT_UPGRADE_MARKER_KEY,
  recordSilentUpgradeStart
} from "../js/auth/boot-session.mjs";

const PROFILE = "11111111-1111-4111-8111-111111111111";
let auth;

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" }
});
const ticketResponse = (ticket) => jsonResponse({
  ticket,
  expires_in: 600,
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  profile_id: PROFILE
});

beforeAll(async () => {
  globalThis.state = { currentUser: {} };
  globalThis.loader = { show: vi.fn(), hide: vi.fn() };
  globalThis.showToast = vi.fn();
  globalThis.getRoleDefinition = () => null;
  await import("../js/auth.js");
  auth = window.auth;
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  auth._appTicketClient = null;
  auth._appLoginAvailable = false;
  auth._appSessionMemory = null;
  auth._appSessionStorageFailed = false;
  auth._refreshWork = null;
  auth.metadata = { authorization_endpoint: "https://sso.example.test/oidc/auth", token_endpoint: "https://sso.example.test/oidc/token" };
  auth.config.clientId = "test-client";
  Object.defineProperty(window.navigator, "locks", { configurable: true, value: undefined });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubFetch(handler) {
  const fetchMock = vi.fn(async (url, init) => handler(String(url), init));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const tokenCalls = (fetchMock) => fetchMock.mock.calls.filter(([url]) => String(url) === "/api/auth/token");

function useLegacyTokens() {
  localStorage.setItem(auth.keys.accessToken, "legacy-access");
  localStorage.setItem(auth.keys.refreshToken, "legacy-refresh");
  localStorage.setItem(auth.keys.idToken, "legacy-id");
  localStorage.setItem(auth.keys.expiresAt, String(Date.now() + 3600_000));
}

describe("新登入標記", () => {
  it("沒有標記也沒有舊 token：沒登入", () => {
    expect(auth.isLoggedIn()).toBe(false);
    expect(auth.isAppSessionActive()).toBe(false);
  });

  it("activateAppSession 之後算登入中，身分鍵是 profile id，登入走新登入", () => {
    auth.activateAppSession({ profileId: PROFILE });
    expect(JSON.parse(localStorage.getItem(APP_SESSION_KEY)).profileId).toBe(PROFILE);
    expect(auth.isLoggedIn()).toBe(true);
    expect(auth.getIdentitySubject()).toBe(`profile:${PROFILE}`);
    expect(auth.isAppLoginAvailable()).toBe(true);
  });

  it("activateAppSession 清掉「剛才的登入沒回來」標記（#707）", () => {
    localStorage.setItem(auth.keys.flowStartedAt, String(Date.now() - 60_000));
    auth.activateAppSession({ profileId: PROFILE });
    expect(localStorage.getItem(auth.keys.flowStartedAt)).toBeNull();
  });

  it("舊版：身分鍵還是 Logto sub", () => {
    const payload = btoa(JSON.stringify({ sub: "logto-sub" })).replace(/=+$/, "");
    localStorage.setItem(auth.keys.idToken, `x.${payload}.y`);
    expect(auth.getIdentitySubject()).toBe("logto-sub");
  });

  it("localStorage 寫不進去時，這一頁照樣記得", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceeded"); });
    auth.activateAppSession({ profileId: PROFILE });
    expect(auth.isAppSessionActive()).toBe(true);
  });

  it("別的分頁登出（標記被清掉）：這個分頁也算登出，不看記憶體那份", () => {
    auth.activateAppSession({ profileId: PROFILE });
    localStorage.removeItem(APP_SESSION_KEY);
    expect(auth.isAppSessionActive()).toBe(false);
    expect(auth.isLoggedIn()).toBe(false);
  });

  it("讀 localStorage 出錯：才看記憶體那份", () => {
    auth.activateAppSession({ profileId: PROFILE });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    expect(auth.isAppSessionActive()).toBe(true);
  });

  it("啟用時立刻清掉舊的 Logto token（可能是另一個帳號），只清憑證", () => {
    useLegacyTokens();
    localStorage.setItem("nlc_supabase_profile", "{}");
    auth.activateAppSession({ profileId: PROFILE });
    for (const key of ["accessToken", "idToken", "refreshToken", "expiresAt"]) {
      expect(localStorage.getItem(auth.keys[key])).toBeNull();
    }
    expect(localStorage.getItem("nlc_supabase_profile")).toBe("{}");
    expect(auth.getIdentitySubject()).toBe(`profile:${PROFILE}`);
  });

  it("啟用＝升級成功：清掉悄悄升級的退避標記", () => {
    recordSilentUpgradeStart(localStorage);
    auth.activateAppSession({ profileId: PROFILE });
    expect(localStorage.getItem(SILENT_UPGRADE_MARKER_KEY)).toBeNull();
  });
});

describe("getValidAccessToken 用短效票", () => {
  it("回 /api/auth/token 的票，同一張票重複用", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    const fetchMock = stubFetch(() => ticketResponse("ticket-1"));
    expect(await auth.getValidAccessToken()).toBe("ticket-1");
    expect(await auth.getValidAccessToken()).toBe("ticket-1");
    expect(tokenCalls(fetchMock)).toHaveLength(1);
    expect(localStorage.getItem(auth.keys.accessToken)).toBeNull();
  });

  it("force（Edge Function 拒絕了票）：換一張新的", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    let n = 0;
    const fetchMock = stubFetch(() => ticketResponse(`ticket-${++n}`));
    await auth.getValidAccessToken();
    expect(await auth.getValidAccessToken(true)).toBe("ticket-2");
    expect(tokenCalls(fetchMock)).toHaveLength(2);
  });

  it("伺服器說登出、沒有舊 token：清標記、發出登入過期事件、丟登入過期", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    stubFetch(() => jsonResponse({ state: "signed_out" }, 401));
    const expired = vi.fn();
    window.addEventListener("auth:session-expired", expired);
    await expect(auth.getValidAccessToken()).rejects.toMatchObject({ code: "AUTH_SESSION_EXPIRED" });
    window.removeEventListener("auth:session-expired", expired);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(auth.isAppSessionActive()).toBe(false);
    expect(auth.isLoggedIn()).toBe(false);
  });

  it("伺服器說登出（401）：重新登入走新登入（401 證明新登入開著），不是退回舊的 Logto 登入", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    auth._appLoginAvailable = false; // 已啟用的裝置開機不跑檢查，這個旗標本來就沒設
    stubFetch(() => jsonResponse({ state: "signed_out" }, 401));
    await expect(auth.getValidAccessToken()).rejects.toMatchObject({ code: "AUTH_SESSION_EXPIRED" });
    expect(auth.isAppSessionActive()).toBe(false);
    expect(auth.isAppLoginAvailable()).toBe(true);
  });

  it("用新登入時，舊 token 就算又出現（另一個帳號）也不拿來用", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    useLegacyTokens();
    stubFetch(() => jsonResponse({ state: "signed_out" }, 401));
    await expect(auth.getValidAccessToken()).rejects.toMatchObject({ code: "AUTH_SESSION_EXPIRED" });
  });

  it("新登入沒開（503 ticket_not_configured）：登入過期，之後登入走舊登入，開機先不問", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    stubFetch(() => jsonResponse({ error: "ticket_not_configured" }, 503));
    await expect(auth.getValidAccessToken()).rejects.toMatchObject({ code: "AUTH_SESSION_EXPIRED" });
    expect(auth.isAppSessionActive()).toBe(false);
    expect(auth.isAppLoginAvailable()).toBe(false);
    expect(localStorage.getItem(NEW_LOGIN_OFF_KEY)).toBeTruthy();
  });

  it("暫時拿不到票、沒有舊 token：重試後丟 OFFLINE_AUTH_UNAVAILABLE，標記留著（不是登出）", async () => {
    vi.useFakeTimers();
    auth.activateAppSession({ profileId: PROFILE });
    const fetchMock = stubFetch(() => jsonResponse({ error: "session_store_unavailable" }, 503));
    const pending = auth.getValidAccessToken();
    const settled = expect(pending).rejects.toMatchObject({ code: "OFFLINE_AUTH_UNAVAILABLE" });
    await vi.advanceTimersByTimeAsync(7000);
    await settled;
    expect(tokenCalls(fetchMock)).toHaveLength(3);
    expect(auth.isAppSessionActive()).toBe(true);
    expect(auth.isLoggedIn()).toBe(true);
  });

  it("暫時拿不到票、手上有舊 token：也不改用舊 token（可能不是同一個人），當離線", async () => {
    vi.useFakeTimers();
    auth.activateAppSession({ profileId: PROFILE });
    useLegacyTokens();
    stubFetch(() => { throw new TypeError("Failed to fetch"); });
    const pending = auth.getValidAccessToken();
    const settled = expect(pending).rejects.toMatchObject({ code: "OFFLINE_AUTH_UNAVAILABLE" });
    await vi.advanceTimersByTimeAsync(7000);
    await settled;
    expect(auth.isAppSessionActive()).toBe(true);
  });
});

describe("舊 token 收尾", () => {
  it("retireLegacyTokens：新登入啟用中才清，只清 Logto 憑證", () => {
    useLegacyTokens();
    localStorage.setItem("nlc_supabase_profile", "{}");
    auth.retireLegacyTokens();
    expect(localStorage.getItem(auth.keys.refreshToken)).toBe("legacy-refresh");

    auth.activateAppSession({ profileId: PROFILE });
    useLegacyTokens();
    auth.retireLegacyTokens();
    for (const key of ["accessToken", "idToken", "refreshToken", "expiresAt"]) {
      expect(localStorage.getItem(auth.keys[key])).toBeNull();
    }
    expect(localStorage.getItem("nlc_supabase_profile")).toBe("{}");
    expect(auth.isLoggedIn()).toBe(true);
  });

  it("handleAppTicketUnsupported：用新登入時清標記、記下新登入沒開，不拿舊 token 重送", () => {
    auth.activateAppSession({ profileId: PROFILE });
    useLegacyTokens();
    expect(auth.handleAppTicketUnsupported()).toBe(false);
    expect(auth.isAppSessionActive()).toBe(false);
    expect(auth.isAppLoginAvailable()).toBe(false);
    expect(localStorage.getItem(NEW_LOGIN_OFF_KEY)).toBeTruthy();
  });

  it("handleAppTicketUnsupported：本來就用舊 token（Edge Function 只是順便回報）：可以重送", () => {
    useLegacyTokens();
    expect(auth.handleAppTicketUnsupported()).toBe(true);
  });

  it("舊 token 被 Logto 拒絕的整批清除不會清到新登入標記", () => {
    auth.activateAppSession({ profileId: PROFILE });
    auth._clearStoredTokens();
    expect(auth.isAppSessionActive()).toBe(true);
  });
});

describe("登入與登出", () => {
  it("新登入可以用：整頁導去 /api/auth/login?returnTo=…，不走舊的 Logto 授權", async () => {
    auth.setAppLoginAvailable(true);
    const navigate = vi.spyOn(auth, "_navigateToAuthorization").mockImplementation(() => {});
    const legacy = vi.spyOn(auth, "_redirectToAuthorization");
    await auth.startInteractiveLogin({ intent: "login", returnTo: "/exam.html?paper=p1" });
    expect(navigate).toHaveBeenCalledWith(`/api/auth/login?returnTo=${encodeURIComponent("/exam.html?paper=p1")}&app=browser`);
    expect(legacy).not.toHaveBeenCalled();
    expect(localStorage.getItem(auth.keys.flowStartedAt)).toBeTruthy();
  });

  it("換帳號（#615）：帶 prompt=login", async () => {
    auth.setAppLoginAvailable(true);
    localStorage.setItem("nlc_auth_sign_in_prompt", "login");
    const navigate = vi.spyOn(auth, "_navigateToAuthorization").mockImplementation(() => {});
    await auth.startInteractiveLogin({ intent: "login", returnTo: "/" });
    expect(navigate).toHaveBeenCalledWith("/api/auth/login?returnTo=%2F&prompt=login&app=browser");
    expect(localStorage.getItem("nlc_auth_sign_in_prompt")).toBeNull();
  });

  it("新登入沒開：照舊走 Logto 授權", async () => {
    const navigate = vi.spyOn(auth, "_navigateToAuthorization").mockImplementation(() => {});
    await auth.startInteractiveLogin({ intent: "login", returnTo: "/" });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(String(navigate.mock.calls[0][0])).toMatch(/^https:\/\/sso\.example\.test\/oidc\/auth\?/);
  });

  it("登出：POST /api/auth/logout（帶 x-nlc-auth），清新登入標記", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    const fetchMock = stubFetch(() => jsonResponse({ ok: true }));
    vi.spyOn(auth, "_finishLocalLogout").mockImplementation(() => {});
    await auth.logout();
    const logoutCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/auth/logout");
    expect(logoutCall).toBeTruthy();
    expect(logoutCall[1].method).toBe("POST");
    expect(new Headers(logoutCall[1].headers).get("x-nlc-auth")).toBe("1");
    expect(auth.isAppSessionActive()).toBe(false);
    expect(auth._finishLocalLogout).toHaveBeenCalledTimes(1);
  });

  it("登出時伺服器連不上：照樣登出，記下「登出待完成」（下次開機補送）", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    stubFetch(() => { throw new TypeError("offline"); });
    vi.spyOn(auth, "_finishLocalLogout").mockImplementation(() => {});
    await auth.logout();
    expect(auth._finishLocalLogout).toHaveBeenCalledTimes(1);
    expect(auth.isLoggedIn()).toBe(false);
    expect(localStorage.getItem(AUTH_LOGOUT_PENDING_KEY)).toBeTruthy();
  });

  it("登出成功：清掉之前留下的「登出待完成」", async () => {
    localStorage.setItem(AUTH_LOGOUT_PENDING_KEY, "1");
    auth.activateAppSession({ profileId: PROFILE });
    stubFetch(() => jsonResponse({ ok: true }));
    vi.spyOn(auth, "_finishLocalLogout").mockImplementation(() => {});
    await auth.logout();
    expect(localStorage.getItem(AUTH_LOGOUT_PENDING_KEY)).toBeNull();
  });

  it("會友自己按新登入：不用再補送上次的登出", async () => {
    localStorage.setItem(AUTH_LOGOUT_PENDING_KEY, "1");
    auth.setAppLoginAvailable(true);
    vi.spyOn(auth, "_navigateToAuthorization").mockImplementation(() => {});
    await auth.startInteractiveLogin({ intent: "login", returnTo: "/" });
    expect(localStorage.getItem(AUTH_LOGOUT_PENDING_KEY)).toBeNull();
  });
});

describe("找回計畫（#664）在新登入的裝置上", () => {
  const recovered = { access_token: "recovered-access", refresh_token: "recovered-refresh", id_token: "x.e30.y", expires_in: 3600 };

  it("撤銷伺服器那個指著舊帳號的 session、關掉新登入、存找回的 token，升級標記重置", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    recordSilentUpgradeStart(localStorage);
    sessionStorage.setItem(SILENT_UPGRADE_GUARD_KEY, "1");
    const fetchMock = stubFetch(() => jsonResponse({ ok: true }));
    await auth.commitPlanRecoveryTokens(recovered);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/auth/logout")).toBe(true);
    expect(auth.isAppSessionActive()).toBe(false);
    expect(localStorage.getItem(auth.keys.refreshToken)).toBe("recovered-refresh");
    expect(localStorage.getItem(SILENT_UPGRADE_MARKER_KEY)).toBeNull();
    expect(sessionStorage.getItem(SILENT_UPGRADE_GUARD_KEY)).toBeNull();
    expect(localStorage.getItem(AUTH_LOGOUT_PENDING_KEY)).toBeNull();
  });

  it("撤銷不成功：記下「登出待完成」", async () => {
    auth.activateAppSession({ profileId: PROFILE });
    stubFetch(() => { throw new TypeError("offline"); });
    await auth.commitPlanRecoveryTokens(recovered);
    expect(localStorage.getItem(AUTH_LOGOUT_PENDING_KEY)).toBeTruthy();
    expect(localStorage.getItem(auth.keys.refreshToken)).toBe("recovered-refresh");
  });

  it("舊版的裝置：不呼叫 /api/auth/logout", async () => {
    const fetchMock = stubFetch(() => jsonResponse({ ok: true }));
    await auth.commitPlanRecoveryTokens(recovered);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(auth.keys.refreshToken)).toBe("recovered-refresh");
  });
});
