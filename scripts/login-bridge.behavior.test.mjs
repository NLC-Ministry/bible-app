// @vitest-environment jsdom
// #798：登入一次就好。用首頁真正的登入卡 DOM 實際跑 db.js＋auth.js＋auth-launch.mjs 的開機，
// 假的只有網路和跳頁。考試頁的同類情況在 standalone-login.behavior.test.mjs。
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthContinuation, serializeAuthContinuation } from "../js/auth-continuation.mjs";
import { NEW_LOGIN_OFF_KEY } from "../js/auth/boot-session.mjs";
import { OFFLINE_IDENTITY_KEY } from "../js/data/offline-identity.mjs";

const PROFILE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const LINE = `${SAFARI} Line/14.12.0`;
const html = readFileSync("index.html", "utf8");
const loginCard = html.slice(html.indexOf('<div class="login-gate hidden" id="login-gate">'), html.indexOf("<!-- Verse Note Editor Mount Root"));
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" }
});
const bridged = (path = "/", returnTo = "/") => `${path}${path.includes("?") ? "&" : "?"}auth_bridge_attempted=1&version=1&openExternalBrowser=1&auth_continuation=${
  encodeURIComponent(serializeAuthContinuation(createAuthContinuation({ intent: "login", returnTo })))}`;

const signedIn = () => {
  server.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
  server.token = () => jsonResponse({ ticket: "t", expires_in: 600, profile_id: PROFILE });
};
const down = () => {
  server.session = () => jsonResponse({ error: "session_store_unavailable" }, 503);
  server.token = () => jsonResponse({ error: "session_store_unavailable" }, 503);
};
const justReturned = () => { document.cookie = "nlc_login_returned=1; Path=/"; };
const returnedFlag = () => document.cookie.includes("nlc_login_returned=1");
const flagDevice = (profileId = PROFILE) => localStorage.setItem("nlc_app_session", JSON.stringify({ profileId }));
const rememberDevice = (profileId = PROFILE) => localStorage.setItem(OFFLINE_IDENTITY_KEY, JSON.stringify({
  schemaVersion: 1, verifiedAt: new Date(Date.now() - 86400000).toISOString(),
  logtoSub: `profile:${profileId}`, profile: { id: profileId, name: "測試" }
}));

let server;
let navigations;
let userAgent;

async function boot(url, prepare = () => {}) {
  vi.resetModules();
  document.body.innerHTML = `${loginCard}<div class="app-layout hidden"></div><div id="connection-status"><span class="status-text"></span></div>`;
  window.history.replaceState({}, "", url);
  await import("../js/auth.js");
  await import("../js/auth-launch.mjs");
  window.auth.config.clientId = "test-client";
  vi.stubGlobal("auth", window.auth);
  vi.stubGlobal("authLaunch", window.authLaunch);
  await import("../js/db.js");
  vi.stubGlobal("db", window.db);
  vi.spyOn(window.auth, "_navigateToAuthorization").mockImplementation((to) => { navigations.push(to); });
  vi.spyOn(window.auth, "_redirectToAuthorization").mockImplementation(async (c) => { navigations.push(`legacy:${c?.returnTo}`); });
  vi.spyOn(window.auth, "_startSystemBrowserTransition").mockImplementation(() => { navigations.push("external-browser"); });
  vi.spyOn(window.db, "_navigateForAuth").mockImplementation((to) => { navigations.push(to); });
  prepare();
  return window.db.init();
}

const gate = () => document.getElementById("login-gate");
const button = () => document.getElementById("btn-gate-nlc-login");
const loginUrl = (to) => new URL(to, "https://example.test");

// 第一次載入這幾個大檔要轉譯，慢的電腦會超過單一測試的時限；先載入一次。
beforeAll(async () => {
  await import("../js/auth.js").catch(() => {});
  await import("../js/db.js").catch(() => {});
}, 60_000);

beforeEach(() => {
  for (const level of ["warn", "error", "log"]) vi.spyOn(console, level).mockImplementation(() => {});
  localStorage.clear();
  sessionStorage.clear();
  document.cookie = "nlc_login_returned=; Path=/; Max-Age=0";
  navigations = [];
  userAgent = SAFARI;
  vi.spyOn(window.navigator, "userAgent", "get").mockImplementation(() => userAgent);
  server = { session: () => jsonResponse({ state: "signed_out" }), token: () => jsonResponse({ state: "signed_out" }, 401) };
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const target = String(url);
    if (target === "/api/auth/session") return server.session();
    if (target === "/api/auth/token") return server.token();
    if (target.includes("/nlc-session")) {
      return jsonResponse({ edge_session: true, session_source: "app_ticket", profile: { id: PROFILE, name: "測試" }, locked_fields: [] });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  }));
  vi.stubGlobal("SUPABASE_CONFIG", { url: "https://supabase.example.test", anonKey: "anon" });
  vi.stubGlobal("supabase", { createClient: () => ({ auth: {
    getSession: async () => ({ data: { session: null } }), onAuthStateChange: vi.fn(), getUser: async () => ({ data: { user: null } })
  } }) });
  vi.stubGlobal("CHURCH_PLAN_PRESETS", {});
  vi.stubGlobal("getPresetKeyByName", () => null);
  vi.stubGlobal("getRoleDefinition", () => null);
  vi.stubGlobal("getDisplayName", (v) => (typeof v === "string" ? v : v?.name || ""));
  vi.stubGlobal("showToast", vi.fn());
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal("state", { currentUser: {}, currentProfileId: null, activePlans: [], readingLogs: [], isSupabaseMode: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("按下「登入」馬上有反應（#820）", () => {
  it("連按只去登入一次；按鈕換字並停用，沒有離開就恢復", async () => {
    await boot("/");
    expect(button().textContent).toBe("登入");
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i += 1) button().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(navigations).toHaveLength(1);
      expect(button().disabled).toBe(true);
      expect(button().textContent).toBe("正在前往會員中心…");
      vi.advanceTimersByTime(8000);
      expect(button().disabled).toBe(false);
      expect(button().textContent).toBe("登入");
    } finally {
      vi.useRealTimers();
    }
  });

  it("按返回回到登入卡（bfcache）或換成別張卡：按鈕馬上能按", async () => {
    await boot("/");
    const { refreshLoginRetryHint } = await import("../js/login-retry-hint.mjs");
    button().click();
    refreshLoginRetryHint(gate());
    expect([button().disabled, button().textContent]).toEqual([false, "登入"]);
    button().click();
    window.db._showBootBlockCard({ reason: "member_not_registered" });
    expect([button().disabled, button().textContent]).toEqual([false, "去註冊"]);
  });

  it("主畫面 App 按「用其他方式登入」：不再等 Safari，在 App 內去登入；晚到的連結不會蓋掉按鈕文字", async () => {
    Object.defineProperty(window.navigator, "standalone", { configurable: true, value: true });
    try {
      const answer = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (url, init) => String(url) === "/api/auth/handoff"
        ? jsonResponse(JSON.parse(init.body).action === "start" ? { challenge: "c1", code: "41", expires_in: 3600 } : { state: "waiting" })
        : answer(url, init)));
      await boot("/");
      const open = gate().querySelector("[data-login-line-open]");
      await vi.waitFor(() => expect(open.getAttribute("href")).toContain("handoff=c1"));
      expect([open.textContent, button().textContent]).toEqual(["用 LINE 登入", "用其他方式登入"]);
      open.addEventListener("click", (event) => event.preventDefault()); // jsdom 不能真的開 Safari
      open.click();
      expect(localStorage.getItem("nlc_login_handoff")).not.toBeNull();
      button().click();
      expect(navigations).toHaveLength(1);
      expect(loginUrl(navigations[0]).pathname).toBe("/api/auth/login");
      expect(localStorage.getItem("nlc_login_handoff")).toBeNull();
      open.click(); // 正在前往登入頁：不會又開始 Safari 那一次
      expect(localStorage.getItem("nlc_login_handoff")).toBeNull();
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect([button().disabled, button().textContent]).toEqual([true, "正在前往會員中心…"]);
      const { releaseLoginButton } = await import("../js/login-button-busy.mjs");
      releaseLoginButton();
      expect([button().disabled, button().textContent]).toEqual([false, "用其他方式登入"]);
    } finally {
      delete window.navigator.standalone;
      const { stopLineHandoff } = await import("../js/login-handoff.mjs");
      stopLineHandoff(gate());
    }
  });
});

describe("從 LINE 轉到瀏覽器（網址帶接續登入的參數）", () => {
  it("這個瀏覽器已經登入：不再登入一次，參數從網址拿掉，留在原本的頁面", async () => {
    flagDevice();
    signedIn();
    await boot(bridged("/?from=notification"));
    expect(navigations).toEqual([]);
    expect(window.location.search).toBe("?from=notification");
    expect(window.auth.isAppSessionActive()).toBe(true);
  });

  it("本機標記不見、伺服器說還登入著：一樣不再登入", async () => {
    signedIn();
    await boot(bridged());
    expect(navigations).toEqual([]);
    expect(window.auth.isAppSessionActive()).toBe(true);
  });

  it("沒登入：只去登入一次，回到原本要去的頁面；按返回回來的網址不會再登入", async () => {
    rememberDevice(); // 這台登入過，自動轉 SSO 也符合條件：兩條路不能都跳
    await boot(bridged("/", "/?resume=plan"));
    expect(navigations).toHaveLength(1);
    expect(loginUrl(navigations[0]).pathname).toBe("/api/auth/login");
    expect(loginUrl(navigations[0]).searchParams.get("returnTo")).toBe("/?resume=plan");
    expect(loginUrl(navigations[0]).searchParams.get("from")).toBe("bridge");
    expect(window.location.search).toBe("");
  });

  it("轉不出去、還在 LINE 裡：停在登入卡，不會用同一個網址一直重開", async () => {
    userAgent = LINE;
    await boot(bridged());
    expect(navigations).toEqual([]);
    expect(gate().classList.contains("hidden")).toBe(false);
    expect(button().dataset.loginGateMode).toBe("sso");
  });

  it("上次登出還沒撤銷成功：不自動接續，「待登出」的標記留著", async () => {
    signedIn(); // 伺服器其實還登入著
    localStorage.setItem("nlc_auth_logout_pending", "1");
    await boot(bridged());
    expect(navigations).toEqual([]);
    expect(localStorage.getItem("nlc_auth_logout_pending")).toBe("1");
    expect(button().dataset.loginGateMode).toBe("sso");
  });

  it("還在 LINE 裡、手上有舊版登入：不悄悄轉去升級", async () => {
    // 同樣的情況在一般瀏覽器會悄悄升級；續期一律成功，差別只在是不是還在 LINE 裡
    const attempt = async (agent) => {
      userAgent = agent;
      navigations = [];
      sessionStorage.clear();
      localStorage.clear();
      localStorage.setItem("nlc_refresh_token", "old");
      await boot(bridged(), () => {
        vi.spyOn(window.auth, "refreshTokens").mockResolvedValue(true);
        vi.spyOn(window.auth, "getValidAccessToken").mockResolvedValue("old");
      });
      return navigations.filter((to) => to.includes("/api/auth/login"));
    };
    expect(await attempt(SAFARI)).toHaveLength(1);
    expect(await attempt(LINE)).toEqual([]);
  });

  it("問不到伺服器：不自動去登入（可能其實登入著），留在登入卡", async () => {
    down();
    await boot(bridged());
    expect(navigations).toEqual([]);
    expect(gate().classList.contains("hidden")).toBe(false);
  });
});

describe("剛從登入頁回來", () => {
  it("問不到伺服器：請他再試一次，不是登入卡，也不自動去登入", async () => {
    justReturned();
    down();
    expect(await boot("/")).toBe(false);
    expect(navigations).toEqual([]);
    expect(gate().classList.contains("hidden")).toBe(false);
    expect(button().dataset.loginGateMode).toBe("offline");
    expect(button().textContent).toBe("再試一次");
    expect(document.getElementById("login-gate-subtitle").textContent).toContain("已經登入");
    expect(returnedFlag()).toBe(true); // 再試一次時還要記得
  });

  it("問不到伺服器、裝置上留著上一個人的資料：不先載入上一個人", async () => {
    justReturned();
    down();
    flagDevice(OTHER);
    rememberDevice(OTHER);
    localStorage.setItem("nlc_refresh_token", "old");
    await boot("/");
    expect(window.db.signInUnconfirmed).toBe(true);
    expect(state.currentProfileId).toBeNull();
    expect(button().textContent).toBe("再試一次");
  });

  it("開機後續的載入（app.js 照樣會呼叫）也不能帶進上一個人的暫存資料", async () => {
    justReturned();
    down();
    flagDevice(OTHER);
    localStorage.setItem("nlc_edge_session_expires_at", String(Date.now() + 600000));
    localStorage.setItem("nlc_supabase_profile", JSON.stringify({ id: OTHER, name: "別人" }));
    await boot("/");
    await window.db.loadUserData(true);
    await window.db.syncNlcSessionWithSupabase();
    await window.db.refreshAppSessionState({ force: true });
    window.db.tryRestoreOfflineSession();
    expect(state.currentProfileId).toBeNull();
    expect(button().textContent).toBe("再試一次");
  });

  it("確認是另一個人：上一個人的會員資料暫存不採用", async () => {
    justReturned();
    signedIn();
    flagDevice(OTHER);
    localStorage.setItem("nlc_edge_session_expires_at", String(Date.now() + 600000));
    localStorage.setItem("nlc_supabase_profile", JSON.stringify({ id: OTHER, name: "別人" }));
    await boot("/");
    expect(state.currentProfileId).toBe(PROFILE);
  });

  it("伺服器說沒登入、手上還有舊版登入：不拿它頂替，也不自動轉", async () => {
    justReturned();
    localStorage.setItem("nlc_refresh_token", "old");
    localStorage.setItem("nlc_access_token", "old");
    await boot("/");
    expect(navigations).toEqual([]);
    expect(window.auth.isLoggedIn()).toBe(false);
    expect(button().dataset.loginGateMode).toBe("sso");
  });

  it("裝置離線也一樣：不還原上一個人的快照", async () => {
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    justReturned();
    rememberDevice(OTHER);
    await boot("/");
    expect(state.currentProfileId).toBeNull();
    expect(button().textContent).toBe("再試一次");
  });

  it("伺服器確認登入：進 App、換成這次登入的人、標記清掉", async () => {
    justReturned();
    signedIn();
    flagDevice(OTHER);
    await boot("/");
    expect(navigations).toEqual([]);
    expect(JSON.parse(localStorage.getItem("nlc_app_session")).profileId).toBe(PROFILE);
    expect(returnedFlag()).toBe(false);
  });

  it("兩個請求之間在別的分頁換了帳號：重問會員狀態，不把別人的註冊卡給他看", async () => {
    justReturned();
    signedIn();
    const answers = [{ state: "needs_registration", block: { reason: "member_not_registered" }, profile_id: OTHER }];
    const current = server.session;
    server.session = () => (answers.length ? jsonResponse(answers.shift()) : current());
    await boot("/");
    expect(state.currentProfileId).toBe(PROFILE);
    expect(window.auth.isAppSessionActive()).toBe(true);
  });

  it("換帳號後又登出了：重問兩個都說登出，不用先前那張票進 App", async () => {
    const session = [{ state: "signed_in", block: null, profile_id: OTHER }];
    const ticket = [{ ticket: "t", expires_in: 600, profile_id: PROFILE }];
    server.session = () => jsonResponse(session.shift() || { state: "signed_out" });
    server.token = () => (ticket.length ? jsonResponse(ticket.shift()) : jsonResponse({ state: "signed_out" }, 401));
    await boot("/");
    expect(window.auth.isAppSessionActive()).toBe(false);
    expect(button().dataset.loginGateMode).toBe("sso");
  });

  it.each([
    ["還是不同人", () => jsonResponse({ ticket: "t", expires_in: 600, profile_id: PROFILE })],
    ["票問不到", () => jsonResponse({ error: "down" }, 503)]
  ])("重問後分不清是誰（%s）：只請他再試一次，不用舊版登入或離線快照", async (_name, second) => {
    rememberDevice(OTHER);
    localStorage.setItem("nlc_refresh_token", "old");
    let asked = 0;
    server.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: OTHER });
    server.token = () => (asked++ ? second() : jsonResponse({ ticket: "t", expires_in: 600, profile_id: PROFILE }));
    await boot("/");
    expect(state.currentProfileId).toBeNull();
    expect(button().textContent).toBe("再試一次");
  });

  it("之前記著「新登入沒開」也要實際問一次", async () => {
    justReturned();
    signedIn();
    localStorage.setItem(NEW_LOGIN_OFF_KEY, JSON.stringify({ until: Date.now() + 3600000 }));
    await boot("/");
    expect(window.auth.isAppSessionActive()).toBe(true);
  });

  it("伺服器明確說沒登入（瀏覽器沒收下 cookie）：顯示登入卡，不自動再轉一次", async () => {
    justReturned();
    rememberDevice();
    await boot("/");
    expect(navigations).toEqual([]);
    expect(button().dataset.loginGateMode).toBe("sso");
    expect(returnedFlag()).toBe(false);

    await boot("/"); // 重新整理
    expect(navigations).toEqual([]);
  });

  it("上次登出還沒撤銷成功：照登出處理，不說「已經登入」", async () => {
    justReturned();
    down();
    localStorage.setItem("nlc_auth_logout_pending", "1");
    await boot("/");
    expect(window.db.signInUnconfirmed).toBe(false);
  });
});

it("平常開 App（沒有剛登入的標記）連不上時，行為不變：顯示登入卡", async () => {
  down();
  await boot("/");
  expect(button().dataset.loginGateMode).toBe("sso");
  expect(navigations).toEqual([]);
});
