// #738：開機只問一次「我是什麼狀態」，決定要做的一件事。
// 純函式：輸入 GET /api/auth/session 與 POST /api/auth/token 的結果、舊 Logto token、這個分頁試過悄悄升級沒、
// 連線狀態；輸出一個動作。離線或伺服器 5xx 絕對不顯示登入卡；新登入還沒開（票 503）一律走舊路徑。
import { describe, expect, it } from "vitest";
import {
  BOOT_ACTIONS,
  buildLoginUrl,
  buildSilentLoginUrl,
  currentReturnPath,
  decideBootAction
} from "../js/auth/boot-state.mjs";

const PROFILE = "11111111-1111-4111-8111-111111111111";
const signedIn = { ok: true, state: "signed_in", block: null, profile_id: PROFILE };
const signedOut = { ok: true, state: "signed_out" };
const needsRegistration = { ok: true, state: "needs_registration", block: { reason: "member_not_registered" }, profile_id: PROFILE };
const inactive = { ok: true, state: "inactive", block: { reason: "inactive_membership" }, profile_id: PROFILE };
const serverDown = { ok: false, reason: "server", status: 503 };
const networkDown = { ok: false, reason: "network" };
const apiMissing = { ok: false, reason: "missing", status: 404 };

const ticketOk = { ok: true, ticket: "t", profileId: PROFILE };
const ticketSignedOut = { ok: false, reason: "signed_out" };
const ticketNotConfigured = { ok: false, reason: "not_configured" };
const ticketUnavailable = { ok: false, reason: "unavailable" };

const base = { online: true, hasLegacyTokens: false, upgradeAttempted: false, returnPath: "/" };
const decide = (overrides) => decideBootAction({ ...base, ...overrides });

describe("decideBootAction：有新 session", () => {
  it("還沒拿票：先拿票", () => {
    expect(decide({ session: signedIn }).action).toBe(BOOT_ACTIONS.FETCH_TICKET);
  });

  it("signed_in＋拿到票：進 App，資料請求改用短效票", () => {
    const result = decide({ session: signedIn, ticket: ticketOk });
    expect(result).toMatchObject({ action: BOOT_ACTIONS.ENTER_APP, useAppSession: true, profileId: PROFILE, loginAvailable: true });
  });

  it("signed_in 帶著其他阻擋原因：照樣進 App，原因交給呼叫端", () => {
    const block = { reason: "member_context_unavailable" };
    const result = decide({ session: { ...signedIn, block }, ticket: ticketOk });
    expect(result.action).toBe(BOOT_ACTIONS.ENTER_APP);
    expect(result.block).toEqual(block);
  });

  it("needs_registration：註冊卡，帶著阻擋原因", () => {
    const result = decide({ session: needsRegistration, ticket: ticketOk });
    expect(result).toMatchObject({ action: BOOT_ACTIONS.REGISTRATION_CARD, block: { reason: "member_not_registered" }, useAppSession: true });
  });

  it("inactive：無法使用卡", () => {
    expect(decide({ session: inactive, ticket: ticketOk }).action).toBe(BOOT_ACTIONS.INACTIVE_CARD);
  });

  it.each([
    ["signed_in", signedIn],
    ["needs_registration", needsRegistration],
    ["inactive", inactive]
  ])("%s 但新登入還沒開（票 503 ticket_not_configured）：走舊路徑", (_label, session) => {
    for (const hasLegacyTokens of [true, false]) {
      expect(decide({ session, ticket: ticketNotConfigured, hasLegacyTokens }).action).toBe(BOOT_ACTIONS.LEGACY);
    }
  });

  it("signed_in、票暫時拿不到、有舊 token：先用舊 token", () => {
    expect(decide({ session: signedIn, ticket: ticketUnavailable, hasLegacyTokens: true }).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("signed_in、票暫時拿不到、沒有舊 token：照樣用新 session（之後拿不到票會走離線，不叫登入）", () => {
    const result = decide({ session: signedIn, ticket: ticketUnavailable });
    expect(result).toMatchObject({ action: BOOT_ACTIONS.ENTER_APP, useAppSession: true });
    expect(result.action).not.toBe(BOOT_ACTIONS.LOGIN_CARD);
  });

  it("signed_in 但兩個請求之間 session 沒了（票 401）：當成 signed_out", () => {
    expect(decide({ session: signedIn, ticket: ticketSignedOut }).action).toBe(BOOT_ACTIONS.LOGIN_CARD);
  });
});

describe("decideBootAction：離線與伺服器故障", () => {
  it.each([
    ["裝置離線", { online: false, session: null }],
    ["伺服器 5xx", { session: serverDown }],
    ["網路錯誤", { session: networkDown }],
    ["伺服器回了看不懂的狀態", { session: { ok: true, state: "weird" } }],
    ["沒有結果", { session: undefined }]
  ])("%s、這台裝置用過新登入、沒有舊 token → 離線模式", (_label, overrides) => {
    expect(decide({ ...overrides, wasOnAppSession: true }).action).toBe(BOOT_ACTIONS.OFFLINE);
  });

  it.each([
    ["裝置離線", { online: false, session: null }],
    ["伺服器 5xx", { session: serverDown }],
    ["403（標頭被擋）", { session: { ok: false, reason: "server", status: 403 } }],
    ["網路錯誤", { session: networkDown }],
    ["沒有結果", { session: undefined }]
  ])("%s、沒有證據用過新登入（新會友、登出過的人）→ 舊路徑，不是離線卡（才按得到登入）", (_label, overrides) => {
    expect(decide(overrides).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("/api/auth 還沒設定（503 auth_not_configured）：舊路徑，記下新登入沒開", () => {
    for (const wasOnAppSession of [true, false]) {
      const result = decide({ session: { ok: false, reason: "not_configured", status: 503 }, wasOnAppSession });
      expect(result).toMatchObject({ action: BOOT_ACTIONS.LEGACY, newLoginOff: true });
    }
  });

  it("票 503 ticket_not_configured：記下新登入沒開；暫時連不上不記", () => {
    expect(decide({ session: signedOut, ticket: ticketNotConfigured }).newLoginOff).toBe(true);
    expect(decide({ session: serverDown }).newLoginOff).toBeFalsy();
    expect(decide({ session: signedIn, ticket: ticketUnavailable }).newLoginOff).toBeFalsy();
  });

  it.each([
    ["裝置離線", { online: false }],
    ["伺服器 5xx", { session: serverDown }],
    ["網路錯誤", { session: networkDown }]
  ])("%s、有舊 token → 舊路徑（它自己會離線讀）", (_label, overrides) => {
    expect(decide({ ...overrides, hasLegacyTokens: true }).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("/api/auth 不存在（本機開發）：舊路徑", () => {
    expect(decide({ session: apiMissing }).action).toBe(BOOT_ACTIONS.LEGACY);
    expect(decide({ session: apiMissing, wasOnAppSession: true }).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("這些情況都不是登入卡", () => {
    for (const session of [serverDown, networkDown, apiMissing, undefined]) {
      for (const hasLegacyTokens of [true, false]) {
        for (const wasOnAppSession of [true, false]) {
          expect(decide({ session, hasLegacyTokens, wasOnAppSession }).action).not.toBe(BOOT_ACTIONS.LOGIN_CARD);
        }
      }
    }
  });
});

describe("decideBootAction：signed_out 與舊使用者悄悄升級", () => {
  it("新登入還沒開（票 503）：舊路徑，不悄悄導", () => {
    for (const hasLegacyTokens of [true, false]) {
      const result = decide({ session: signedOut, ticket: ticketNotConfigured, hasLegacyTokens });
      expect(result.action).toBe(BOOT_ACTIONS.LEGACY);
      expect(result.loginAvailable).toBeFalsy();
    }
  });

  it("問不出新登入能不能用（票暫時拿不到）：舊路徑", () => {
    expect(decide({ session: signedOut, ticket: ticketUnavailable, hasLegacyTokens: true }).action).toBe(BOOT_ACTIONS.LEGACY);
  });

  it("新登入已開、沒有舊 token：登入卡，登入走 /api/auth/login", () => {
    expect(decide({ session: signedOut, ticket: ticketSignedOut })).toMatchObject({
      action: BOOT_ACTIONS.LOGIN_CARD,
      loginAvailable: true,
      useAppSession: false
    });
  });

  it("有舊 token、還沒續期：先用舊路徑續期一次", () => {
    expect(decide({ session: signedOut, ticket: ticketSignedOut, hasLegacyTokens: true }).action)
      .toBe(BOOT_ACTIONS.REFRESH_LEGACY);
  });

  it("續期成功：悄悄整頁導去 /api/auth/login，帶著目前頁面", () => {
    const result = decide({
      session: signedOut,
      ticket: ticketSignedOut,
      hasLegacyTokens: true,
      legacyRefresh: "ok",
      returnPath: "/read?book=JHN&chapter=3"
    });
    expect(result.action).toBe(BOOT_ACTIONS.SILENT_UPGRADE);
    expect(result.url).toBe(`/api/auth/login?returnTo=${encodeURIComponent("/read?book=JHN&chapter=3")}&from=silent_upgrade`);
  });

  it("續期被 Logto 拒絕：登入卡", () => {
    expect(decide({ session: signedOut, ticket: ticketSignedOut, hasLegacyTokens: true, legacyRefresh: "rejected" }).action)
      .toBe(BOOT_ACTIONS.LOGIN_CARD);
  });

  it("續期時連不上 Logto：舊路徑（離線讀），不叫登入", () => {
    expect(decide({ session: signedOut, ticket: ticketSignedOut, hasLegacyTokens: true, legacyRefresh: "unreachable" }).action)
      .toBe(BOOT_ACTIONS.LEGACY);
  });

  it("這個分頁已經導過一次、回來還是 signed_out：不再導（防無限導向），舊 token 交給舊路徑", () => {
    for (const legacyRefresh of [undefined, "ok"]) {
      const result = decide({ session: signedOut, ticket: ticketSignedOut, hasLegacyTokens: true, upgradeAttempted: true, legacyRefresh });
      expect(result.action).toBe(BOOT_ACTIONS.LEGACY);
      expect(result.loginAvailable).toBe(true);
    }
  });

  it("session 說 signed_out 但票拿到了（剛在別的分頁登入）：進 App", () => {
    expect(decide({ session: signedOut, ticket: ticketOk }).action).toBe(BOOT_ACTIONS.ENTER_APP);
  });
});

describe("剛從登入頁回來（justSignedIn，#798）", () => {
  const signedOut = { ok: true, state: "signed_out" };
  const out = { ok: false, reason: "signed_out" };
  const decide = (input) => decideBootAction({ justSignedIn: true, ...input });

  it("問不到（離線、5xx、票暫時拿不到）：請他再試一次，有沒有舊 token 都一樣", () => {
    for (const hasLegacyTokens of [true, false]) {
      expect(decide({ online: false, hasLegacyTokens }).action).toBe(BOOT_ACTIONS.OFFLINE);
      expect(decide({ session: { ok: false, reason: "unavailable" }, hasLegacyTokens }).action).toBe(BOOT_ACTIONS.OFFLINE);
      expect(decide({ session: signedOut, ticket: { ok: false, reason: "unavailable" }, hasLegacyTokens }).action).toBe(BOOT_ACTIONS.OFFLINE);
    }
  });

  it("明確沒登入：登入卡，不用手上的舊 token", () => {
    expect(decide({ session: signedOut, ticket: out, hasLegacyTokens: true }).action).toBe(BOOT_ACTIONS.LOGIN_CARD);
    expect(decide({ session: signedOut, ticket: out, hasLegacyTokens: true, upgradeAttempted: true }).action).toBe(BOOT_ACTIONS.LOGIN_CARD);
  });

  it("會員狀態和短效票說的不是同一個人（重問過還是不同）：不進 App", () => {
    const input = { session: { ok: true, state: "signed_in", profile_id: "a" }, ticket: { ok: true, ticket: "t", profileId: "b" } };
    expect(decide(input).action).toBe(BOOT_ACTIONS.OFFLINE);
    expect(decideBootAction({ ...input, hasLegacyTokens: true })).toMatchObject({ action: BOOT_ACTIONS.OFFLINE, reason: "profile_mismatch" });
  });

  it("新登入被關掉：沒有舊 token 就走舊的登入；有的話不直接拿來用", () => {
    const off = { ok: false, reason: "not_configured" };
    expect(decide({ session: off })).toMatchObject({ action: BOOT_ACTIONS.LEGACY, newLoginOff: true });
    expect(decide({ session: off, hasLegacyTokens: true }).action).toBe(BOOT_ACTIONS.OFFLINE);
  });
});

describe("currentReturnPath／buildLoginUrl：只帶本站路徑", () => {
  it("取 pathname＋search＋hash", () => {
    expect(currentReturnPath({ pathname: "/read", search: "?book=GEN", hash: "#v3" })).toBe("/read?book=GEN#v3");
  });

  it.each([
    ["沒有 location", undefined],
    ["// 開頭（別站）", { pathname: "//evil.example/x", search: "", hash: "" }],
    ["反斜線", { pathname: "/\\evil.example", search: "", hash: "" }],
    ["/api/ 底下", { pathname: "/api/auth/logout", search: "", hash: "" }],
    ["控制字元", { pathname: "/read\n", search: "", hash: "" }]
  ])("%s → /", (_label, location) => {
    expect(currentReturnPath(location)).toBe("/");
  });

  it("太長的網址退回 /", () => {
    expect(currentReturnPath({ pathname: `/${"a".repeat(600)}`, search: "", hash: "" })).toBe("/");
  });

  it("悄悄升級不帶 prompt（要 Logto 自動放行）", () => {
    const url = buildSilentLoginUrl("/?resume=plan");
    expect(url).toBe("/api/auth/login?returnTo=%2F%3Fresume%3Dplan&from=silent_upgrade");
    expect(url).not.toContain("prompt");
  });

  it("換帳號帶 prompt=login，其他值不帶", () => {
    expect(buildLoginUrl("/", { prompt: "login" })).toBe("/api/auth/login?returnTo=%2F&prompt=login");
    expect(buildLoginUrl("/", { prompt: "consent" })).toBe("/api/auth/login?returnTo=%2F");
    expect(buildLoginUrl("/", { trigger: "button" })).toBe("/api/auth/login?returnTo=%2F&from=button");
  });

  it("不合法的 returnTo 改成 /", () => {
    expect(buildSilentLoginUrl("https://evil.example/")).toBe("/api/auth/login?returnTo=%2F&from=silent_upgrade");
  });

  it.each([
    [{ navigator: {} }, "browser"],
    [{ navigator: { standalone: true } }, "standalone"],
    [{ matchMedia: (query) => ({ matches: query === "(display-mode: standalone)" }) }, "standalone"]
  ])("由瀏覽器回報 %j 啟動環境", (browser, mode) => {
    vi.stubGlobal("window", browser);
    try {
      expect(buildLoginUrl("/")).toBe(`/api/auth/login?returnTo=%2F&app=${mode}`);
      expect(buildSilentLoginUrl("/")).toBe(`/api/auth/login?returnTo=%2F&from=silent_upgrade&app=${mode}`);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
