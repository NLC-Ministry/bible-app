// #738：開機只問一次「我是什麼狀態」，決定要做的一件事。
// 純函式：輸入 GET /api/auth/session 的結果、舊 Logto token、這個分頁試過悄悄升級沒、連線狀態；
// 輸出一個動作。離線或伺服器 5xx 絕對不顯示登入卡。
import { describe, expect, it } from "vitest";
import {
  BOOT_ACTIONS,
  buildSilentLoginUrl,
  currentReturnPath,
  decideBootAction
} from "../js/auth/boot-state.mjs";

const signedIn = { ok: true, state: "signed_in", block: null, profile_id: "p1" };
const signedOut = { ok: true, state: "signed_out" };
const needsRegistration = { ok: true, state: "needs_registration", block: { reason: "member_not_registered" } };
const inactive = { ok: true, state: "inactive", block: { reason: "inactive_membership" } };
const serverDown = { ok: false, reason: "server", status: 503 };
const networkDown = { ok: false, reason: "network" };

const base = { online: true, hasLegacyTokens: false, upgradeAttempted: false, returnPath: "/" };
const decide = (overrides) => decideBootAction({ ...base, ...overrides });

describe("decideBootAction：伺服器說了算的狀態", () => {
  it("signed_in：進 App", () => {
    expect(decide({ session: signedIn }).action).toBe(BOOT_ACTIONS.ENTER_APP);
  });

  it("signed_in 而且還有舊 token：進 App，並清掉舊 token（新 session 已確認）", () => {
    const result = decide({ session: signedIn, hasLegacyTokens: true, upgradeAttempted: true });
    expect(result.action).toBe(BOOT_ACTIONS.ENTER_APP);
    expect(result.clearLegacyTokens).toBe(true);
  });

  it("signed_in 沒有舊 token：不用清", () => {
    expect(decide({ session: signedIn }).clearLegacyTokens).toBe(false);
  });

  it("signed_in 帶著其他阻擋原因：照樣進 App，原因交給呼叫端", () => {
    const block = { reason: "member_context_unavailable" };
    const result = decide({ session: { ...signedIn, block } });
    expect(result.action).toBe(BOOT_ACTIONS.ENTER_APP);
    expect(result.block).toEqual(block);
  });

  it("needs_registration：註冊卡，帶著阻擋原因", () => {
    const result = decide({ session: needsRegistration });
    expect(result.action).toBe(BOOT_ACTIONS.REGISTRATION_CARD);
    expect(result.block).toEqual({ reason: "member_not_registered" });
  });

  it("inactive：無法使用卡", () => {
    expect(decide({ session: inactive }).action).toBe(BOOT_ACTIONS.INACTIVE_CARD);
  });

  it.each([
    ["needs_registration", needsRegistration],
    ["inactive", inactive]
  ])("%s 有舊 token：不悄悄導向、也還不清舊 token（只有 signed_in 才清）", (_label, session) => {
    const result = decide({ session, hasLegacyTokens: true });
    expect(result.action).not.toBe(BOOT_ACTIONS.SILENT_UPGRADE);
    expect(result.clearLegacyTokens).toBe(false);
  });
});

describe("decideBootAction：離線與伺服器故障絕不顯示登入卡", () => {
  it.each([
    ["裝置離線", { online: false, session: null }],
    ["裝置離線但手上有舊的 signed_out 結果", { online: false, session: signedOut }],
    ["伺服器 5xx", { session: serverDown }],
    ["網路錯誤", { session: networkDown }],
    ["伺服器回了看不懂的狀態", { session: { ok: true, state: "weird" } }],
    ["沒有結果", { session: undefined }],
    ["伺服器 5xx，手上有舊 token", { session: serverDown, hasLegacyTokens: true }]
  ])("%s → 離線模式", (_label, overrides) => {
    const result = decide(overrides);
    expect(result.action).toBe(BOOT_ACTIONS.OFFLINE);
    expect(result.action).not.toBe(BOOT_ACTIONS.LOGIN_CARD);
    expect(result.clearLegacyTokens).toBe(false);
  });
});

describe("decideBootAction：signed_out 與舊使用者悄悄升級", () => {
  it("沒有舊 token：登入卡", () => {
    expect(decide({ session: signedOut }).action).toBe(BOOT_ACTIONS.LOGIN_CARD);
  });

  it("有舊 token、還沒續期：先用舊路徑續期一次", () => {
    expect(decide({ session: signedOut, hasLegacyTokens: true }).action).toBe(BOOT_ACTIONS.REFRESH_LEGACY);
  });

  it("續期成功：悄悄整頁導去 /api/auth/login，帶著目前頁面", () => {
    const result = decide({
      session: signedOut,
      hasLegacyTokens: true,
      legacyRefresh: "ok",
      returnPath: "/read?book=JHN&chapter=3"
    });
    expect(result.action).toBe(BOOT_ACTIONS.SILENT_UPGRADE);
    expect(result.url).toBe(`/api/auth/login?returnTo=${encodeURIComponent("/read?book=JHN&chapter=3")}`);
  });

  it("續期被 Logto 拒絕：登入卡", () => {
    expect(decide({ session: signedOut, hasLegacyTokens: true, legacyRefresh: "rejected" }).action)
      .toBe(BOOT_ACTIONS.LOGIN_CARD);
  });

  it("續期時連不上 Logto：離線模式，不叫登入", () => {
    expect(decide({ session: signedOut, hasLegacyTokens: true, legacyRefresh: "unreachable" }).action)
      .toBe(BOOT_ACTIONS.OFFLINE);
  });

  it("這個分頁已經導過一次、回來還是 signed_out：登入卡，不再導（防無限導向）", () => {
    for (const legacyRefresh of [undefined, "ok"]) {
      expect(decide({ session: signedOut, hasLegacyTokens: true, upgradeAttempted: true, legacyRefresh }).action)
        .toBe(BOOT_ACTIONS.LOGIN_CARD);
    }
  });

  it("signed_out 不清舊 token（可能下個分頁還能升級）", () => {
    expect(decide({ session: signedOut, hasLegacyTokens: true, legacyRefresh: "rejected" }).clearLegacyTokens)
      .toBe(false);
  });
});

describe("currentReturnPath／buildSilentLoginUrl：只帶本站路徑", () => {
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

  it("組出 /api/auth/login?returnTo=…，不帶 prompt（要 Logto 自動放行）", () => {
    const url = buildSilentLoginUrl("/?resume=plan");
    expect(url).toBe("/api/auth/login?returnTo=%2F%3Fresume%3Dplan");
    expect(url).not.toContain("prompt");
  });

  it("不合法的 returnTo 改成 /", () => {
    expect(buildSilentLoginUrl("https://evil.example/")).toBe("/api/auth/login?returnTo=%2F");
  });
});
