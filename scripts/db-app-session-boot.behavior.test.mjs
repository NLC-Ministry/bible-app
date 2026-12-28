// @vitest-environment jsdom
// #738：db.js 開機接上新登入（_bootAppSession）＋ nlc-session 用短效票的收尾。
// 實際跑 db.js，假的是 auth 物件、fetch 和登入卡的 DOM（取自 index.html）。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_LOGOUT_PENDING_KEY } from "../js/auth/app-ticket.mjs";
import { createBootReporter } from "../js/performance/boot-beacon.mjs";
import {
  SILENT_UPGRADE_GUARD_KEY,
  SILENT_UPGRADE_MARKER_KEY,
  recordSilentUpgradeStart
} from "../js/auth/boot-session.mjs";

const PROFILE = "11111111-1111-4111-8111-111111111111";
const html = readFileSync("index.html", "utf8");
const loginCard = html.slice(html.indexOf('<div class="login-gate hidden" id="login-gate">'), html.indexOf("<!-- Verse Note Editor Mount Root"));

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" }
});

let db;
let fakeAuth;
let routes;
let loginRetryHint;

function makeAuth(overrides = {}) {
  let appSession = false;
  return {
    keys: { idToken: "nlc_id_token" },
    isAppSessionActive: vi.fn(() => appSession),
    activateAppSession: vi.fn(() => { appSession = true; }),
    deactivateAppSession: vi.fn(() => { appSession = false; }),
    setAppLoginAvailable: vi.fn(),
    getAppTicketClient: vi.fn(() => ({ getTicket: async () => routes.ticket() })),
    refreshTokens: vi.fn(async () => true),
    isLoggedIn: vi.fn(() => appSession),
    getIdentitySubject: vi.fn(() => (appSession ? `profile:${PROFILE}` : null)),
    getLogtoSubject: vi.fn(() => null),
    getValidAccessToken: vi.fn(async () => "bearer"),
    handleAppTicketUnsupported: vi.fn(() => true),
    retireLegacyTokens: vi.fn(),
    ...overrides
  };
}

beforeEach(async () => {
  vi.resetModules();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = `${loginCard}<div class="app-layout"></div><div id="connection-status"><span class="status-text"></span></div>`;
  routes = {
    session: () => jsonResponse({ state: "signed_out" }),
    ticket: () => ({ ok: false, reason: "signed_out" }),
    logout: () => jsonResponse({ ok: true }),
    nlcSession: []
  };
  fakeAuth = makeAuth();
  vi.stubGlobal("auth", fakeAuth);
  vi.stubGlobal("CHURCH_PLAN_PRESETS", {});
  vi.stubGlobal("getPresetKeyByName", () => null);
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const target = String(url);
    if (target === "/api/auth/session") return routes.session();
    if (target === "/api/auth/logout") return routes.logout();
    if (target.includes("/nlc-session")) {
      const next = routes.nlcSession.shift();
      return next ? next() : jsonResponse({ error: "unexpected" }, 500);
    }
    return jsonResponse({ error: "unexpected" }, 500);
  }));
  vi.stubGlobal("state", {
    isSupabaseMode: true,
    supabaseConfig: { url: "https://supabase.example.test", anonKey: "anon" },
    supabase: { auth: {} },
    currentUser: {},
    currentProfileId: null
  });
  await import("../js/db.js?db-app-session-boot");
  loginRetryHint = await import("../js/login-retry-hint.mjs");
  db = window.db;
  db.applyNlcProfile = vi.fn();
  db.storeOfflineIdentity = vi.fn();
  db.setOfflineNavLock = vi.fn();
  vi.spyOn(db, "updateAuthUI").mockImplementation(() => {});
  db.refreshRoleDependentUI = vi.fn();
  vi.spyOn(db, "_navigateForAuth").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = "";
});

const gate = () => document.getElementById("login-gate");
const title = () => gate().querySelector(".login-title").textContent;
const button = () => document.getElementById("btn-gate-nlc-login");

it("shows the sign-in button and records its readiness before any tab renders", () => {
  const marks = new Map();
  vi.stubGlobal("__bootMark", name => {
    expect(gate().classList.contains("hidden")).toBe(false);
    expect(button().dataset.loginGateMode).toBe("sso");
    expect(button().disabled).toBe(false);
    marks.set(`boot:${name}`, [{ startTime: 123 }]);
  });
  db.showSignInGate();

  const sendBeacon = vi.fn();
  const report = createBootReporter({
    document,
    navigator: { sendBeacon },
    performance: {
      getEntriesByName: name => marks.get(name) || [],
      getEntriesByType: () => []
    }
  });
  report({ kind: "boot", buildId: "20261218090000", loggedIn: false });
  expect(sendBeacon).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sendBeacon.mock.calls[0][1])).toMatchObject({ login_ready_ms: 123, first_tab_ms: null });
});

it("有近期身分快照但剛登入失敗：留在登入卡、顯示原因並清除開始標記", async () => {
  const startKey = loginRetryHint.LOGIN_FLOW_STARTED_AT_KEY;
  localStorage.setItem(startKey, String(Date.now() - 30_000));
  sessionStorage.setItem(startKey, String(Date.now() - 30_000));
  localStorage.setItem("offline_trusted_identity", JSON.stringify({ profile: { id: PROFILE }, verifiedAt: new Date().toISOString() }));
  window.history.replaceState({}, "", "/?auth_error=member_sync_unavailable");
  vi.stubGlobal("SUPABASE_CONFIG", { url: "https://supabase.example.test", anonKey: "anon" });
  vi.spyOn(db, "createSupabaseClient").mockReturnValue({ auth: {
    getSession: vi.fn(async () => ({ data: { session: null } })), onAuthStateChange: vi.fn()
  } });
  vi.spyOn(db, "autoRedirectToSso");
  fakeAuth.handleCallback = vi.fn(async () => false);
  db.updateAuthUI.mockRestore();

  expect(await db.init()).toBe(false);
  expect(db.autoRedirectToSso).not.toHaveBeenCalled();
  expect(window.location.search).toBe("");
  expect(localStorage.getItem(startKey)).toBeNull();
  expect(sessionStorage.getItem(startKey)).toBeNull();
  const hint = gate().querySelector("[data-login-retry-hint]");
  expect(hint.classList.contains("hidden")).toBe(false);
  expect(hint.textContent).toBe("教會的登入系統暫時連不上，請過幾分鐘再按一次「登入」。");
  db.updateAuthUI({ user: { id: PROFILE } });
  expect(loginRetryHint.getPageLoginError()).toBe("");
});

describe("_bootAppSession", () => {
  it("signed_in＋拿到票：啟用新登入（之後的資料請求用票），往下走原本的登入流程", async () => {
    routes.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    routes.ticket = () => ({ ok: true, ticket: "t", profileId: PROFILE });
    expect(await db._bootAppSession()).toBeUndefined();
    expect(fakeAuth.activateAppSession).toHaveBeenCalledWith({ profileId: PROFILE });
    expect(fakeAuth.setAppLoginAvailable).toHaveBeenCalledWith(true);
  });

  it("回到首頁有 auth_error，但 session 已有效：進 App、不設登入失敗提示", async () => {
    routes.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    routes.ticket = () => ({ ok: true, ticket: "t", profileId: PROFILE });
    window.history.replaceState({}, "", "/?auth_error=sso_unavailable");
    expect(await db._bootAppSession()).toBeUndefined();
    expect(fakeAuth.activateAppSession).toHaveBeenCalledWith({ profileId: PROFILE });
    expect(loginRetryHint.getPageLoginError()).toBe("");
  });

  it("/api/auth/session 要帶 x-nlc-auth: 1", async () => {
    await db._bootAppSession();
    const call = fetch.mock.calls.find(([url]) => url === "/api/auth/session");
    expect(new Headers(call[1].headers).get("x-nlc-auth")).toBe("1");
  });

  it("needs_registration：顯示註冊卡（不是登入卡），開機停在這裡", async () => {
    routes.session = () => jsonResponse({ state: "needs_registration", block: { reason: "member_not_registered" }, profile_id: PROFILE });
    routes.ticket = () => ({ ok: true, ticket: "t", profileId: PROFILE });
    expect(await db._bootAppSession()).toBe(false);
    expect(gate().classList.contains("hidden")).toBe(false);
    expect(title()).toBe("請先到會員中心註冊");
    expect(button().textContent).toBe("去註冊");
    expect(button().dataset.loginGateMode).toBe("hub-continue");
    expect(fakeAuth.activateAppSession).toHaveBeenCalled();
  });

  it("inactive：顯示無法使用卡", async () => {
    routes.session = () => jsonResponse({ state: "inactive", block: { reason: "inactive_membership" }, profile_id: PROFILE });
    routes.ticket = () => ({ ok: true, ticket: "t", profileId: PROFILE });
    expect(await db._bootAppSession()).toBe(false);
    expect(title()).toBe("目前無法使用聖經速讀");
    expect(button().textContent).not.toBe("登入");
  });

  it("舊使用者：續期成功就悄悄整頁導去 /api/auth/login，並記下這個分頁導過了", async () => {
    localStorage.setItem("nlc_refresh_token", "rt");
    window.history.replaceState({}, "", "/?tab=plan");
    expect(await db._bootAppSession()).toBe(false);
    expect(fakeAuth.refreshTokens).toHaveBeenCalledTimes(1);
    expect(db._navigateForAuth).toHaveBeenCalledWith(`/api/auth/login?returnTo=${encodeURIComponent("/?tab=plan")}&from=silent_upgrade&app=browser`);
    expect(sessionStorage.getItem(SILENT_UPGRADE_GUARD_KEY)).toBeTruthy();
  });

  it("新登入還沒開（票 503）：往下走舊路徑，不導向、不啟用新登入", async () => {
    localStorage.setItem("nlc_refresh_token", "rt");
    routes.ticket = () => ({ ok: false, reason: "not_configured" });
    expect(await db._bootAppSession()).toBeUndefined();
    expect(db._navigateForAuth).not.toHaveBeenCalled();
    expect(fakeAuth.refreshTokens).not.toHaveBeenCalled();
    expect(fakeAuth.activateAppSession).not.toHaveBeenCalled();
    expect(fakeAuth.setAppLoginAvailable).not.toHaveBeenCalled();
  });

  it("新登入已開、沒有舊 token、signed_out：往下走（顯示登入卡），登入按鈕走新登入", async () => {
    expect(await db._bootAppSession()).toBeUndefined();
    expect(fakeAuth.setAppLoginAvailable).toHaveBeenCalledWith(true);
    expect(fakeAuth.activateAppSession).not.toHaveBeenCalled();
  });

  it("新登入因帳號停用被擋（/?auth_error=account_inactive）：顯示無法使用卡，網址參數拿掉", async () => {
    window.history.replaceState({}, "", "/?auth_error=account_inactive");
    expect(await db._bootAppSession()).toBe(false);
    expect(title()).toBe("目前無法使用聖經速讀");
    expect(window.location.search).toBe("");
  });

  it("帳號停用被擋、但新登入沒開（舊路徑）：一樣顯示無法使用卡", async () => {
    window.history.replaceState({}, "", "/?auth_error=account_inactive");
    routes.session = () => jsonResponse({ error: "auth_not_configured" }, 503);
    expect(await db._bootAppSession()).toBe(false);
    expect(title()).toBe("目前無法使用聖經速讀");
  });

  it("悄悄升級的回呼失敗（舊路徑）：auth_error 也從網址拿掉，記在退避標記上，不再導", async () => {
    localStorage.setItem("nlc_refresh_token", "rt");
    recordSilentUpgradeStart(localStorage);
    window.history.replaceState({}, "", "/?tab=plan&auth_error=account_unresolved");
    expect(await db._bootAppSession()).toBeUndefined();
    expect(window.location.search).toBe("?tab=plan");
    expect(JSON.parse(localStorage.getItem(SILENT_UPGRADE_MARKER_KEY)).lastError).toBe("account_unresolved");
    expect(db._navigateForAuth).not.toHaveBeenCalled();
    expect(fakeAuth.refreshTokens).not.toHaveBeenCalled();
  });

  it("伺服器 503、這台用過新登入（快照是 profile:）、沒能離線讀：顯示「暫時連不上」，不是登入卡", async () => {
    localStorage.setItem("offline_trusted_identity", JSON.stringify({ logtoSub: `profile:${PROFILE}` }));
    vi.spyOn(db, "tryRestoreOfflineSession").mockReturnValue(false);
    routes.session = () => jsonResponse({ error: "session_store_unavailable" }, 503);
    routes.ticket = () => ({ ok: false, reason: "unavailable" });
    expect(await db._bootAppSession()).toBe(false);
    expect(title()).toBe("暫時連不上");
    expect(button().textContent).toBe("再試一次");
    expect(button().dataset.loginGateMode).toBe("offline");
    expect(button().textContent).not.toBe("登入");
  });

  it("伺服器 503、沒有任何憑證、沒用過新登入（新會友、登出過的人）：往下走原本的流程（按得到登入）", async () => {
    routes.session = () => jsonResponse({ error: "session_store_unavailable" }, 503);
    routes.ticket = () => ({ ok: false, reason: "unavailable" });
    expect(await db._bootAppSession()).toBeUndefined();
    expect(gate().classList.contains("hidden")).toBe(true);
  });

  it("伺服器 503、這台用過新登入、有身分快照：離線讀", async () => {
    localStorage.setItem("offline_trusted_identity", JSON.stringify({ logtoSub: `profile:${PROFILE}` }));
    routes.session = () => jsonResponse({ error: "boom" }, 500);
    routes.ticket = () => ({ ok: false, reason: "unavailable" });
    vi.spyOn(db, "tryRestoreOfflineSession").mockReturnValue(true);
    expect(await db._bootAppSession()).toBe(true);
  });
});

describe("_bootAppSession：上次登出沒撤銷成功", () => {
  it("開機先補送登出，成功就清掉標記、照常判斷", async () => {
    localStorage.setItem(AUTH_LOGOUT_PENDING_KEY, "1");
    routes.session = () => jsonResponse({ state: "signed_out" });
    expect(await db._bootAppSession()).toBeUndefined();
    expect(fetch.mock.calls.some(([url]) => url === "/api/auth/logout")).toBe(true);
    expect(localStorage.getItem(AUTH_LOGOUT_PENDING_KEY)).toBeNull();
  });

  it("補送還是失敗：伺服器說 signed_in 也不進 App（共用裝置不能自己登回去）", async () => {
    localStorage.setItem(AUTH_LOGOUT_PENDING_KEY, "1");
    routes.logout = () => { throw new TypeError("Failed to fetch"); };
    routes.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    routes.ticket = () => ({ ok: true, ticket: "t", profileId: PROFILE });
    expect(await db._bootAppSession()).toBeUndefined();
    expect(fakeAuth.activateAppSession).not.toHaveBeenCalled();
    expect(localStorage.getItem(AUTH_LOGOUT_PENDING_KEY)).toBe("1");
  });
});

describe("refreshAppSessionState：新登入裝置的會員狀態重查", () => {
  beforeEach(() => {
    fakeAuth.activateAppSession({ profileId: PROFILE });
    fakeAuth.activateAppSession.mockClear();
    fakeAuth._resetAppAuthState = vi.fn();
    fakeAuth._signalSessionExpired = vi.fn();
  });

  it("沒在用新登入：不問", async () => {
    fakeAuth.deactivateAppSession();
    expect(await db.refreshAppSessionState()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("問 GET /api/auth/session（帶 x-nlc-auth），一小時內不再問", async () => {
    routes.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    const now = Date.now();
    await db.refreshAppSessionState({ now });
    const call = fetch.mock.calls.find(([url]) => url === "/api/auth/session");
    expect(new Headers(call[1].headers).get("x-nlc-auth")).toBe("1");
    await db.refreshAppSessionState({ now: now + 30 * 60 * 1000 });
    expect(fetch.mock.calls.filter(([url]) => url === "/api/auth/session")).toHaveLength(1);
    await db.refreshAppSessionState({ now: now + 2 * 60 * 60 * 1000 });
    expect(fetch.mock.calls.filter(([url]) => url === "/api/auth/session")).toHaveLength(2);
  });

  it("伺服器說停用了：顯示無法使用卡", async () => {
    routes.session = () => jsonResponse({ state: "inactive", block: { reason: "inactive_membership" }, profile_id: PROFILE });
    await db.refreshAppSessionState();
    expect(gate().classList.contains("hidden")).toBe(false);
    expect(title()).toBe("目前無法使用聖經速讀");
  });

  it("伺服器說還沒註冊：顯示註冊卡", async () => {
    routes.session = () => jsonResponse({ state: "needs_registration", block: { reason: "member_not_registered" }, profile_id: PROFILE });
    await db.refreshAppSessionState();
    expect(title()).toBe("請先到會員中心註冊");
  });

  it("伺服器的 session 沒了：關掉新登入、發登入過期（重新登入走新登入）", async () => {
    routes.session = () => jsonResponse({ state: "signed_out" });
    await db.refreshAppSessionState();
    expect(fakeAuth.deactivateAppSession).toHaveBeenCalled();
    expect(fakeAuth.setAppLoginAvailable).toHaveBeenCalledWith(true);
    expect(fakeAuth._signalSessionExpired).toHaveBeenCalledTimes(1);
  });

  it("連不上：不當成登出，下次再問（不記時間）", async () => {
    routes.session = () => jsonResponse({ error: "session_store_unavailable" }, 503);
    await db.refreshAppSessionState();
    expect(fakeAuth.deactivateAppSession).not.toHaveBeenCalled();
    expect(gate().classList.contains("hidden")).toBe(true);
    routes.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    await db.refreshAppSessionState();
    expect(fetch.mock.calls.filter(([url]) => url === "/api/auth/session")).toHaveLength(2);
  });
});

describe("_requestNlcSession 用短效票", () => {
  it("用新登入時不送舊的 id_token（可能是另一個帳號）", async () => {
    fakeAuth.activateAppSession({ profileId: PROFILE });
    localStorage.setItem("nlc_id_token", "someone-else");
    routes.nlcSession.push(() => jsonResponse({ edge_session: true, session_source: "app_ticket", profile: { id: PROFILE }, locked_fields: [] }));
    await db._requestNlcSession();
    const call = fetch.mock.calls.find(([url]) => String(url).includes("/nlc-session"));
    expect(JSON.parse(call[1].body).id_token).toBeNull();
  });

  it("第一次用票同步成功：清掉舊的 Logto token", async () => {
    routes.nlcSession.push(() => jsonResponse({ edge_session: true, session_source: "app_ticket", profile: { id: PROFILE }, locked_fields: [] }));
    await db._requestNlcSession();
    expect(fakeAuth.retireLegacyTokens).toHaveBeenCalledTimes(1);
  });

  it("用舊 token 同步成功：不清", async () => {
    routes.nlcSession.push(() => jsonResponse({ edge_session: true, profile: { id: PROFILE }, locked_fields: [] }));
    await db._requestNlcSession();
    expect(fakeAuth.retireLegacyTokens).not.toHaveBeenCalled();
  });

  it("Edge Function 還不收票：退回舊 token 重送一次", async () => {
    routes.nlcSession.push(() => jsonResponse({ error: "app_ticket_not_configured" }, 503));
    routes.nlcSession.push(() => jsonResponse({ edge_session: true, profile: { id: PROFILE }, locked_fields: [] }));
    const result = await db._requestNlcSession();
    expect(fakeAuth.handleAppTicketUnsupported).toHaveBeenCalledTimes(1);
    expect(result.edge_session).toBe(true);
  });

  it("Edge Function 還不收票、沒有舊 token 可退：當成登入過期（不是離線）", async () => {
    fakeAuth.handleAppTicketUnsupported.mockReturnValue(false);
    fakeAuth._resetAppAuthState = vi.fn();
    fakeAuth._signalSessionExpired = vi.fn();
    routes.nlcSession.push(() => jsonResponse({ error: "app_ticket_not_configured" }, 503));
    await expect(db._requestNlcSession()).rejects.toMatchObject({ status: 401 });
    expect(fakeAuth._signalSessionExpired).toHaveBeenCalledTimes(1);
  });
});
