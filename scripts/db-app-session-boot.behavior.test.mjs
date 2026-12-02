// @vitest-environment jsdom
// #738：db.js 開機接上新登入（_bootAppSession）＋ nlc-session 用短效票的收尾。
// 實際跑 db.js，假的是 auth 物件、fetch 和登入卡的 DOM（取自 index.html）。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SILENT_UPGRADE_GUARD_KEY } from "../js/auth/boot-session.mjs";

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
  document.body.innerHTML = `${loginCard}<div class="app-layout"></div>`;
  routes = {
    session: () => jsonResponse({ state: "signed_out" }),
    ticket: () => ({ ok: false, reason: "signed_out" }),
    nlcSession: []
  };
  fakeAuth = makeAuth();
  vi.stubGlobal("auth", fakeAuth);
  vi.stubGlobal("CHURCH_PLAN_PRESETS", {});
  vi.stubGlobal("getPresetKeyByName", () => null);
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const target = String(url);
    if (target === "/api/auth/session") return routes.session();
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
  db = window.db;
  db.applyNlcProfile = vi.fn();
  db.storeOfflineIdentity = vi.fn();
  db.setOfflineNavLock = vi.fn();
  db.updateAuthUI = vi.fn();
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

describe("_bootAppSession", () => {
  it("signed_in＋拿到票：啟用新登入（之後的資料請求用票），往下走原本的登入流程", async () => {
    routes.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    routes.ticket = () => ({ ok: true, ticket: "t", profileId: PROFILE });
    expect(await db._bootAppSession()).toBeUndefined();
    expect(fakeAuth.activateAppSession).toHaveBeenCalledWith({ profileId: PROFILE });
    expect(fakeAuth.setAppLoginAvailable).toHaveBeenCalledWith(true);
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
    expect(db._navigateForAuth).toHaveBeenCalledWith(`/api/auth/login?returnTo=${encodeURIComponent("/?tab=plan")}`);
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

  it("伺服器 503、沒有任何登入憑證、也沒有身分快照：顯示「暫時連不上」，不是登入卡", async () => {
    routes.session = () => jsonResponse({ error: "session_store_unavailable" }, 503);
    routes.ticket = () => ({ ok: false, reason: "unavailable" });
    expect(await db._bootAppSession()).toBe(false);
    expect(title()).toBe("暫時連不上");
    expect(button().textContent).toBe("再試一次");
    expect(button().dataset.loginGateMode).toBe("offline");
    expect(button().textContent).not.toBe("登入");
  });

  it("伺服器 503 但有身分快照：離線讀", async () => {
    routes.session = () => jsonResponse({ error: "boom" }, 500);
    routes.ticket = () => ({ ok: false, reason: "unavailable" });
    vi.spyOn(db, "tryRestoreOfflineSession").mockReturnValue(true);
    expect(await db._bootAppSession()).toBe(true);
  });
});

describe("_requestNlcSession 用短效票", () => {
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
