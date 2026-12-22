// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../js/db.js";
import { applyLoginGateView } from "../js/login-onboarding-gate.mjs";
import { refreshLoginRetryHint } from "../js/login-retry-hint.mjs";

const SITE = "https://bible-staging.example.test";
const HINT = "在主畫面的 App 裡沒辦法用 LINE 登入。要用 LINE 的人，請複製下面的網址，貼到 Safari 的網址列打開，再按「登入」選 LINE。登入後請留在 Safari 使用，主畫面的 App 和 Safari 的登入是分開的。";
const COPIED = "已複製，請貼到 Safari";
const COPY_FAILED = "沒複製成功，請長按上面的網址自己複製。";

const gate = () => document.getElementById("login-gate");
const button = () => document.getElementById("btn-gate-nlc-login");
const hint = () => gate().querySelector("[data-login-standalone-hint]");
const copyButton = () => hint().querySelector("[data-login-standalone-copy]");
const copyStatus = () => hint().querySelector("[data-login-standalone-copy-status]");
const isHidden = () => hint().classList.contains("hidden");

function applyView(options = {}) {
  return applyLoginGateView({ hasTokens: false, loginGate: gate(), buttonEl: button(), ...options });
}

beforeEach(() => {
  vi.stubGlobal("navigator", { standalone: true });
  vi.stubGlobal("location", new URL(`${SITE}/?auth_error=example#example`));
  vi.stubGlobal("state", {});
  document.body.innerHTML = `
    <div id="login-gate" class="hidden">
      <h2 class="login-title"></h2>
      <p id="login-gate-subtitle"></p>
      <div data-login-standalone-hint class="hidden">
        <p data-login-standalone-text></p>
        <p data-login-standalone-url></p>
        <button type="button" data-login-standalone-copy></button>
        <p role="status" data-login-standalone-copy-status></p>
      </div>
      <button id="btn-gate-nlc-login"></button>
    </div>
    <div class="app-layout"></div>`;
});

afterEach(() => {
  delete window.APP_COPY;
  vi.unstubAllGlobals();
});

it("實際的登入卡在登入按鈕前放了提示，複製結果使用狀態區", () => {
  const html = new DOMParser().parseFromString(readFileSync("index.html", "utf8"), "text/html");
  const loginGate = html.querySelector("#login-gate");
  const section = loginGate.querySelector("[data-login-standalone-hint]");
  expect(section).not.toBeNull();
  expect(section.classList.contains("hidden")).toBe(true);
  expect(section.compareDocumentPosition(loginGate.querySelector("#btn-gate-nlc-login")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(section.querySelector("[data-login-standalone-copy-status]").getAttribute("role")).toBe("status");
});

describe("主畫面 App 的 LINE 登入提示", () => {
  it("standalone + sso 顯示提示與目前網域", () => {
    expect(applyView().mode).toBe("sso");
    expect(isHidden()).toBe(false);
    expect(hint().querySelector("[data-login-standalone-text]").textContent).toBe(HINT);
    expect(hint().querySelector("[data-login-standalone-url]").textContent).toBe("bible-staging.example.test");
    expect(copyButton().textContent).toBe("複製網址");
  });

  it.each([undefined, false])("standalone 為 %s 時隱藏已顯示過的提示", standalone => {
    hint().classList.remove("hidden");
    vi.stubGlobal("navigator", { standalone });
    applyView();
    expect(isHidden()).toBe(true);
  });

  it.each([
    ["hub-continue", { reason: "member_not_registered" }],
    ["retry-sync", { reason: "member_context_unavailable" }],
    ["enter", null]
  ])("%s 隱藏已顯示過的提示", (mode, block) => {
    hint().classList.remove("hidden");
    expect(applyView({ hasTokens: true, block }).mode).toBe(mode);
    expect(isHidden()).toBe(true);
  });

  it("離線卡覆寫 SSO 畫面後隱藏 LINE 提示", () => {
    hint().classList.remove("hidden");
    window.db._showBootOfflineCard();
    expect(button().dataset.loginGateMode).toBe("offline");
    expect(isHidden()).toBe(true);
  });

  it("重新登入卡從隱藏狀態顯示 LINE 提示", () => {
    window.db.showConnectionError();
    expect(button().dataset.loginGateMode).toBe("sso");
    expect(isHidden()).toBe(false);
    expect(hint().textContent).toContain(HINT);
  });

  it("從 bfcache 回來時依登入按鈕模式刷新提示", () => {
    applyView();
    hint().classList.add("hidden");
    refreshLoginRetryHint(gate(), { nav: { standalone: true } });
    expect(isHidden()).toBe(false);

    button().dataset.loginGateMode = "offline";
    refreshLoginRetryHint(gate(), { nav: { standalone: true } });
    expect(isHidden()).toBe(true);
  });

  it("重繪後只複製一次，複製的是首頁網址", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { standalone: true, clipboard: { writeText } });
    applyView();
    applyView();
    refreshLoginRetryHint(gate());
    copyButton().click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(`${SITE}/`);
    expect(copyStatus().textContent).toBe(COPIED);
  });

  it.each([
    ["拒絕寫入", { writeText: vi.fn().mockRejectedValue(new Error("denied")) }],
    ["沒有 Clipboard API", undefined]
  ])("剪貼簿%s時顯示手動複製提示", async (_label, clipboard) => {
    vi.stubGlobal("navigator", { standalone: true, clipboard });
    applyView();
    copyButton().click();
    await Promise.resolve();
    expect(copyStatus().textContent).toBe(COPY_FAILED);
  });

  it("採用 APP_COPY 的提示、按鈕和複製狀態文案", async () => {
    window.APP_COPY = {
      loginStandaloneHint: { text: "登入說明", copy: "複製", copied: "複製完成" }
    };
    vi.stubGlobal("navigator", { standalone: true, clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    applyView();
    expect(hint().querySelector("[data-login-standalone-text]").textContent).toBe("登入說明");
    expect(copyButton().textContent).toBe("複製");
    copyButton().click();
    await Promise.resolve();
    expect(copyStatus().textContent).toBe("複製完成");
  });
});
