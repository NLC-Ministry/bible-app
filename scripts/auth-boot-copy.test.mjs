// #738：開機四種狀態各一套文案（js/copy/zh-Hant.js 的 APP_COPY.authStates）。
// 會員中心阻擋（還沒註冊／無法使用）不能讀起來像被登出；離線不能叫人登入。
// 註冊與無法使用沿用現有文字（getLoginGateCopy）。
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { BOOT_ACTIONS } from "../js/auth/boot-state.mjs";
import { getBootCardCopy } from "../js/auth/boot-copy.mjs";
import { getLoginGateCopy } from "../js/login-onboarding-gate.mjs";

function loadAppCopy() {
  const sandbox = { window: {} };
  vm.runInNewContext(readFileSync("js/copy/zh-Hant.js", "utf8"), sandbox);
  return sandbox.window.APP_COPY;
}

const pick = ({ title, subtitle, button }) => ({ title, subtitle, button });
const login = pick(getLoginGateCopy(null, { hasTokens: false }));
const register = pick(getLoginGateCopy({ reason: "member_not_registered" }, { hasTokens: true }));
const registerReturned = pick(getLoginGateCopy({ reason: "member_not_registered" }, { hasTokens: true, returnedFromHub: true }));
const inactive = pick(getLoginGateCopy({ reason: "inactive_membership" }, { hasTokens: true }));

afterEach(() => {
  delete globalThis.window;
});

describe("zh-Hant.js 的 authStates 沿用現有文字", () => {
  const copy = loadAppCopy().authStates;

  it("登出：跟現在的登入卡一樣", () => {
    expect(copy.signedOut).toEqual(login);
  });

  it("還沒註冊：跟現在的註冊卡一樣（含剛從會員中心回來的版本）", () => {
    expect(copy.needsRegistration).toEqual(register);
    expect(copy.needsRegistrationReturned).toEqual(registerReturned);
  });

  it("無法使用：跟現在的停用卡一樣", () => {
    expect(copy.inactive).toEqual(inactive);
  });

  it("離線：說明可以先讀、不用重新登入，沒有登入按鈕", () => {
    expect(copy.offline.title).toBeTruthy();
    expect(copy.offline.subtitle).toContain("不用重新登入");
    expect(copy.offline.button).not.toBe("登入");
  });
});

describe("getBootCardCopy", () => {
  it("登入卡：登入按鈕，mode=sso", () => {
    const card = getBootCardCopy(BOOT_ACTIONS.LOGIN_CARD);
    expect(pick(card)).toEqual(login);
    expect(card.mode).toBe("sso");
    expect(card.signedIn).toBe(false);
  });

  it("註冊卡：不是登入按鈕、不是登入卡的標題，標明已登入", () => {
    const card = getBootCardCopy(BOOT_ACTIONS.REGISTRATION_CARD);
    expect(pick(card)).toEqual(register);
    expect(card.mode).toBe("hub-continue");
    expect(card.signedIn).toBe(true);
    expect(card.switchAccount).toBe(true);
  });

  it("註冊卡（剛從會員中心回來）：改成重新確認", () => {
    const card = getBootCardCopy(BOOT_ACTIONS.REGISTRATION_CARD, { returnedFromHub: true });
    expect(pick(card)).toEqual(registerReturned);
    expect(card.mode).toBe("retry-sync");
  });

  it("無法使用卡：前往會員中心，標明已登入", () => {
    const card = getBootCardCopy(BOOT_ACTIONS.INACTIVE_CARD);
    expect(pick(card)).toEqual(inactive);
    expect(card.mode).toBe("hub-continue");
    expect(card.signedIn).toBe(true);
  });

  it("離線：一張說明，不是登入", () => {
    const card = getBootCardCopy(BOOT_ACTIONS.OFFLINE);
    expect(card.mode).toBe("offline");
    expect(card.button).not.toBe("登入");
  });

  it("四種狀態的標題和按鈕都不一樣，會員中心阻擋不會被當成登出", () => {
    const cards = [BOOT_ACTIONS.LOGIN_CARD, BOOT_ACTIONS.REGISTRATION_CARD, BOOT_ACTIONS.INACTIVE_CARD, BOOT_ACTIONS.OFFLINE]
      .map((action) => getBootCardCopy(action));
    expect(new Set(cards.map((card) => card.title)).size).toBe(4);
    expect(new Set(cards.map((card) => card.button)).size).toBe(4);
    for (const card of cards.slice(1)) {
      expect(card.button).not.toBe("登入");
      expect(card.mode).not.toBe("sso");
    }
  });

  it("沒有卡的動作回 null", () => {
    for (const action of [BOOT_ACTIONS.ENTER_APP, BOOT_ACTIONS.SILENT_UPGRADE, BOOT_ACTIONS.REFRESH_LEGACY, "unknown"]) {
      expect(getBootCardCopy(action)).toBeNull();
    }
  });

  it("有 window.APP_COPY 時讀它（之後改字只改 zh-Hant.js）", () => {
    globalThis.window = { APP_COPY: { authStates: { inactive: { title: "T", subtitle: "S", button: "B" } } } };
    expect(pick(getBootCardCopy(BOOT_ACTIONS.INACTIVE_CARD))).toEqual({ title: "T", subtitle: "S", button: "B" });
    // 其他狀態沒有覆寫就用預設
    expect(pick(getBootCardCopy(BOOT_ACTIONS.LOGIN_CARD))).toEqual(login);
  });
});
