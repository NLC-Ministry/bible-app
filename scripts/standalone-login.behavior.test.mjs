// @vitest-environment jsdom
// #789：考試頁（exam.html）、批改頁（grade.html）沒有 app.js、也沒有登入卡。
// 用這兩頁真正的 DOM 實際跑 db.js＋auth.js＋auth-launch.mjs，假的只有網路和跳頁。
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OFFLINE_IDENTITY_KEY } from "../js/data/offline-identity.mjs";
import { serializeAuthContinuation, createAuthContinuation } from "../js/auth-continuation.mjs";

const PROFILE = "11111111-1111-4111-8111-111111111111";
const EXAM = "/exam?paper=p1&return=%2F";
const UA = {
  safari: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  line: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.12.0",
  facebook: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 [FBAN/FBIOS;FBAV/470.0]"
};
const bodyOf = (file) => /<body[^>]*>([\s\S]*?)<\/body>/.exec(readFileSync(file, "utf8"))[1].replace(/<script[\s\S]*?<\/script>/g, "");
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" }
});

let server;
let navigations;
let online;
let userAgent;
let standalone;

function rememberDevice(daysAgo = 1) {
  localStorage.setItem(OFFLINE_IDENTITY_KEY, JSON.stringify({
    schemaVersion: 1,
    verifiedAt: new Date(Date.now() - daysAgo * 86400000).toISOString(),
    logtoSub: `profile:${PROFILE}`,
    profile: { id: PROFILE, name: "測試" }
  }));
}

async function openPage(url, file = "exam.html") {
  vi.resetModules();
  document.body.innerHTML = bodyOf(file);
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
  vi.spyOn(window.auth, "_startSystemBrowserTransition").mockImplementation((c) => { navigations.push(window.auth._buildBridgeUrl(c)); });
  vi.spyOn(window.db, "_navigateForAuth").mockImplementation((to) => { navigations.push(to); });
  standalone = await import("../js/standalone-login.mjs");
}

const signIn = () => standalone.ensureStandaloneLogin({ boot: document.getElementById("exam-boot") || document.getElementById("grade-boot") });
const card = () => document.querySelector("[data-standalone-login]");
const button = () => card()?.querySelector("[data-standalone-login-button]");
const returnToOf = (to) => new URL(to, "https://example.test").searchParams.get("returnTo");

// 第一次載入這幾個大檔要轉譯，慢的電腦會超過單一測試的時限；先載入一次。
beforeAll(async () => {
  await import("../js/auth.js").catch(() => {});
  await import("../js/db.js").catch(() => {});
}, 60_000);

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  localStorage.clear();
  sessionStorage.clear();
  navigations = [];
  online = true;
  userAgent = UA.safari;
  vi.spyOn(window.navigator, "onLine", "get").mockImplementation(() => online);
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
  delete window.auth;
  delete window.authLaunch;
  delete window.db;
});

describe.each([["exam.html", EXAM], ["grade.html", "/grade?paper=p1&attempt=a1"]])("%s 沒登入", (file, url) => {
  it("走新登入，登入完回到同一頁，只啟動一次", async () => {
    await openPage(url, file);
    expect(await signIn()).toBe(false);
    expect(navigations).toHaveLength(1);
    expect(navigations[0]).toMatch(/^\/api\/auth\/login\?/);
    expect(returnToOf(navigations[0])).toBe(url);
  });

  it("這台裝置登入過（首頁會自動轉登入的情況）：一樣回到同一頁，不是首頁", async () => {
    rememberDevice();
    await openPage(url, file);
    expect(await signIn()).toBe(false);
    expect(navigations.map(returnToOf)).toEqual([url]);
  });
});

describe("登入後回來", () => {
  // #798
  const justReturned = () => { document.cookie = "nlc_login_returned=1; Path=/"; };
  afterEach(() => { document.cookie = "nlc_login_returned=; Path=/; Max-Age=0"; });

  it("剛登入、伺服器還問不到：請他再試一次，就算本機留著上一個人的登入標記也不載入考卷", async () => {
    justReturned();
    localStorage.setItem("nlc_app_session", JSON.stringify({ profileId: "22222222-2222-4222-8222-222222222222" }));
    server.session = () => jsonResponse({ error: "down" }, 503);
    server.token = () => jsonResponse({ error: "down" }, 503);
    await openPage(EXAM);
    expect(await signIn()).toBe(false);
    expect(navigations).toEqual([]);
    expect(card().dataset.standaloneLogin).toBe("unreachable");
  });

  it("剛登入、伺服器卻說沒登入：留下按鈕，重新整理也不會自動再送去登入", async () => {
    justReturned();
    for (let i = 0; i < 2; i++) {
      await openPage(EXAM);
      expect(await signIn()).toBe(false);
      expect(card().dataset.standaloneLogin).toBe("signedOut");
    }
    expect(navigations).toEqual([]);
  });

  it("上次登出還沒撤銷成功：不自動登入，「待登出」的標記留著", async () => {
    localStorage.setItem("nlc_auth_logout_pending", "1");
    server.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    await openPage(EXAM);
    expect(await signIn()).toBe(false);
    expect(navigations).toEqual([]);
    expect(localStorage.getItem("nlc_auth_logout_pending")).toBe("1");
  });

  it("已登入：直接進考卷，不跳轉", async () => {
    server.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    server.token = () => jsonResponse({ ticket: "t", expires_in: 600, expires_at: new Date(Date.now() + 600000).toISOString(), profile_id: PROFILE });
    await openPage(EXAM);
    expect(await signIn()).toBe(true);
    expect(navigations).toEqual([]);
    expect(card()).toBeNull();
  });

  it("會員中心查無此人的新帳號：一樣能進考卷", async () => {
    server.session = () => jsonResponse({ state: "needs_registration", block: { reason: "member_not_registered" }, profile_id: PROFILE });
    server.token = () => jsonResponse({ ticket: "t", expires_in: 600, expires_at: new Date(Date.now() + 600000).toISOString(), profile_id: PROFILE });
    await openPage(EXAM);
    expect(await signIn()).toBe(true);
    expect(navigations).toEqual([]);
  });

  it("登入回來還是沒登入：不再自動跳，留下按鈕；按了才再登入", async () => {
    await openPage(EXAM);
    await signIn();
    await openPage(EXAM);
    navigations.length = 0;
    expect(await signIn()).toBe(false);
    expect(navigations).toEqual([]);
    expect(button().textContent).toBe("登入");
    button().click();
    await vi.waitFor(() => expect(navigations).toHaveLength(1));
    expect(returnToOf(navigations[0])).toBe(EXAM);
  });

  it("記不下「自動登入過」就不自動跳，避免循環", async () => {
    await openPage(EXAM);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    await signIn();
    expect(navigations).toEqual([]);
    expect(button()).not.toBeNull();
  });
});

describe("從 LINE／FB 打開考試連結", () => {
  const bridged = (path) => `${path}&auth_bridge_attempted=1&version=1&openExternalBrowser=1&auth_continuation=${encodeURIComponent(
    serializeAuthContinuation(createAuthContinuation({ intent: "login", returnTo: path })))}`;

  it("LINE 裡：轉到系統瀏覽器，帶著同一份考卷；不在 LINE 裡登入", async () => {
    userAgent = UA.line;
    await openPage(EXAM);
    await signIn();
    expect(navigations).toHaveLength(1);
    const url = new URL(navigations[0]);
    expect(url.searchParams.get("openExternalBrowser")).toBe("1");
    expect(url.searchParams.get("paper")).toBe("p1");
  });

  it("到了 Safari：登入一次，回程網址不帶接續參數（不然登入回來又會再登入）", async () => {
    await openPage(bridged(EXAM));
    await signIn();
    expect(navigations).toHaveLength(1);
    expect(returnToOf(navigations[0])).toBe(EXAM);
    expect(window.location.search).not.toContain("auth_continuation");
  });

  it("到了 Safari、Safari 本來就登入著：直接進考卷，不重登", async () => {
    server.session = () => jsonResponse({ state: "signed_in", block: null, profile_id: PROFILE });
    server.token = () => jsonResponse({ ticket: "t", expires_in: 600, expires_at: new Date(Date.now() + 600000).toISOString(), profile_id: PROFILE });
    await openPage(bridged(EXAM));
    expect(await signIn()).toBe(true);
    expect(navigations).toEqual([]);
  });

  it("FB 轉不出去、原地重新載入：不再跳，請會友自己用瀏覽器開，並能複製網址", async () => {
    userAgent = UA.facebook;
    await openPage(bridged(EXAM));
    await signIn();
    expect(navigations).toEqual([]);
    expect(card().textContent).toContain("Safari");
    expect(card().querySelector("[data-standalone-login-copy]")).not.toBeNull();
  });
});

describe("登入在考試頁失效", () => {
  it("背景確認發現登入失效：不會把作答中的人轉走", async () => {
    rememberDevice();
    await openPage(EXAM);
    window.state = globalThis.state;
    window.db.showSessionLostGate();
    expect(navigations).toEqual([]);
  });

  it("問不到伺服器（5xx）：可能其實登入著，不自動送去登入；給再試一次，也能自己選登入", async () => {
    server.session = () => jsonResponse({ error: "session_store_unavailable" }, 503);
    server.token = () => jsonResponse({ error: "session_store_unavailable" }, 503);
    await openPage(EXAM);
    expect(await signIn()).toBe(false);
    expect(navigations).toEqual([]);
    expect(button().textContent).toBe("再試一次");
    card().querySelector("[data-standalone-login-anyway]").click();
    await vi.waitFor(() => expect(navigations).toHaveLength(1));
    expect(navigations[0]).toContain(EXAM);
  });

  it("新登入沒開（退回舊登入時）：一樣自動去登入", async () => {
    server.session = () => jsonResponse({ error: "auth_not_configured" }, 503);
    await openPage(EXAM);
    await signIn();
    expect(navigations).toEqual([`legacy:${EXAM}`]);
  });

  it("瀏覽器封鎖儲存空間：不會停在「載入中」，畫面上有按鈕", async () => {
    await openPage(EXAM);
    vi.stubGlobal("localStorage", new Proxy({}, { get() { throw new DOMException("denied", "SecurityError"); } }));
    expect(await signIn()).toBe(false);
    expect(navigations).toEqual([]);
    expect(button()).not.toBeNull();
  });

  it("裝置離線：不去登入，按鈕是再試一次", async () => {
    online = false;
    await openPage(EXAM);
    expect(await signIn()).toBe(false);
    expect(navigations).toEqual([]);
    expect(button().textContent).toBe("再試一次");
  });
});
