// #738：開機各狀態的卡片文案。文字放在 js/copy/zh-Hant.js 的 APP_COPY.authStates；
// 這裡的預設值跟它一致（scripts/auth-boot-copy.test.mjs 檢查），模組單獨載入時也能用。
//
// 註冊與無法使用沿用現有文字（getLoginGateCopy）。這兩張卡的會友其實已經登入了，
// 所以 signedIn: true、按鈕不是「登入」：畫面不能讀起來像被登出。

import { BOOT_ACTIONS } from "./boot-state.mjs";

const DEFAULT_COPY = Object.freeze({
  signedOut: {
    title: "新生命聖經速讀計畫",
    subtitle: "",
    button: "登入",
  },
  needsRegistration: {
    title: "請先到會員中心註冊",
    subtitle: "這個帳號還沒在教會的會員中心註冊。註冊好回到這裡就能開始。會開啟教會的會員頁面。",
    button: "去註冊",
  },
  needsRegistrationReturned: {
    title: "請先到會員中心註冊",
    subtitle: "還沒看到你在會員中心的資料。如果剛註冊好，請再確認一次。",
    button: "重新確認",
  },
  inactive: {
    title: "目前無法使用聖經速讀",
    subtitle: "如果會員中心已有正確資料，可能是目前畫面尚未更新，可先重新整理最新版；若仍顯示此訊息，請到會員中心查看或聯繫教會同工。",
    button: "前往會員中心",
  },
  offline: {
    title: "暫時連不上",
    subtitle: "可以先離線閱讀。恢復連線後會自動接上，不用重新登入。",
    button: "再試一次",
  },
  signInUnconfirmed: {
    title: "暫時連不上",
    subtitle: "你已經登入了，只是現在還連不上。請再試一次，不用重新登入。",
    button: "再試一次",
  },
});

function copyFor(key) {
  const override = typeof window !== "undefined" && window.APP_COPY && window.APP_COPY.authStates
    ? window.APP_COPY.authStates[key]
    : null;
  return { ...DEFAULT_COPY[key], ...(override || {}) };
}

/**
 * @param {string} action  BOOT_ACTIONS 之一
 * @param {{ returnedFromHub?: boolean, justSignedIn?: boolean }} [options]  剛從會員中心回來（註冊卡改成「重新確認」）
 *   justSignedIn：剛登入完但還問不到伺服器（#798）
 * @returns {{ title: string, subtitle: string, button: string, mode: string, signedIn: boolean,
 *   switchAccount?: boolean } | null}  沒有卡的動作回 null
 */
export function getBootCardCopy(action, { returnedFromHub = false, justSignedIn = false } = {}) {
  switch (action) {
    case BOOT_ACTIONS.LOGIN_CARD:
      return { ...copyFor("signedOut"), mode: "sso", signedIn: false };
    case BOOT_ACTIONS.REGISTRATION_CARD:
      return returnedFromHub
        ? { ...copyFor("needsRegistrationReturned"), mode: "retry-sync", signedIn: true, switchAccount: true }
        : { ...copyFor("needsRegistration"), mode: "hub-continue", signedIn: true, switchAccount: true };
    case BOOT_ACTIONS.INACTIVE_CARD:
      return { ...copyFor("inactive"), mode: "hub-continue", signedIn: true };
    case BOOT_ACTIONS.OFFLINE:
      return { ...copyFor(justSignedIn ? "signInUnconfirmed" : "offline"), mode: "offline", signedIn: false };
    default:
      return null;
  }
}
