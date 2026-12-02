// #738：開機狀態機（純函式）。開機只問一次 GET /api/auth/session，依結果決定要做的一件事。
//
// 規則：
// - 裝置離線、伺服器 5xx、網路錯誤、看不懂的回應：一律離線模式，絕不顯示登入卡。
// - signed_in 進 App；needs_registration／inactive 各一張卡（不是登入卡）。
// - signed_out 而且還有舊的 Logto token（舊版 SPA 登入）：先用舊路徑續期一次；
//   續期成功代表 Logto 的登入狀態還在，整頁導去 /api/auth/login，Logto 會自動放行。
//   同一個分頁只導一次（sessionStorage 標記），回來還是 signed_out 就顯示登入卡。
// - 舊 token 只在新 session 確認是 signed_in 之後才清。
//
// 還沒接進 js/app.js（等 #737 的短效票上線一起接）。

export const BOOT_ACTIONS = Object.freeze({
  ENTER_APP: "enter_app",
  LOGIN_CARD: "login_card",
  REGISTRATION_CARD: "registration_card",
  INACTIVE_CARD: "inactive_card",
  SILENT_UPGRADE: "silent_upgrade",
  OFFLINE: "offline",
  // 中間步驟：呼叫端用舊路徑續期一次，帶著結果（legacyRefresh）再問一次。
  REFRESH_LEGACY: "refresh_legacy"
});

export const LOGIN_PATH = "/api/auth/login";
const MAX_RETURN_PATH_LENGTH = 512;

/**
 * 只接受本站路徑，規則跟伺服器的 safeReturnTo（server/auth/handlers.mjs）一致；
 * 不合法就回 "/"。
 */
export function sanitizeReturnPath(raw) {
  const value = String(raw || "");
  if (!value.startsWith("/") || value.startsWith("//") || value.length > MAX_RETURN_PATH_LENGTH) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return "/";
  try {
    const url = new URL(value, "https://example.invalid");
    if (url.origin !== "https://example.invalid" || url.pathname.startsWith("/api/")) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch (_) {
    return "/";
  }
}

/** 目前頁面（pathname＋search＋hash），給登入完回來用。 */
export function currentReturnPath(location) {
  if (!location) return "/";
  return sanitizeReturnPath(`${location.pathname || ""}${location.search || ""}${location.hash || ""}`);
}

/** 悄悄升級用的登入網址。不帶 prompt，讓 Logto 在登入狀態還在時直接放行。 */
export function buildSilentLoginUrl(returnPath) {
  return `${LOGIN_PATH}?returnTo=${encodeURIComponent(sanitizeReturnPath(returnPath))}`;
}

const KNOWN_STATES = new Set(["signed_in", "signed_out", "needs_registration", "inactive"]);

function result(action, extra = {}) {
  return { action, block: null, clearLegacyTokens: false, ...extra };
}

/**
 * @param {object} input
 * @param {boolean} input.online              navigator.onLine
 * @param {object|null} input.session         fetchAuthSession() 的結果：{ ok: true, state, block, ... } 或 { ok: false, reason }
 * @param {boolean} input.hasLegacyTokens     localStorage 還有舊的 nlc_* Logto token
 * @param {boolean} input.upgradeAttempted    這個分頁已經悄悄導過一次
 * @param {"ok"|"rejected"|"unreachable"} [input.legacyRefresh]  舊路徑續期的結果；還沒續就不給
 * @param {string} [input.returnPath]         目前頁面（currentReturnPath）
 * @returns {{ action: string, block: object|null, clearLegacyTokens: boolean, reason?: string, url?: string }}
 */
export function decideBootAction({
  online = true,
  session = null,
  hasLegacyTokens = false,
  upgradeAttempted = false,
  legacyRefresh,
  returnPath = "/"
} = {}) {
  if (!online) return result(BOOT_ACTIONS.OFFLINE, { reason: "device_offline" });
  if (!session || session.ok !== true || !KNOWN_STATES.has(session.state)) {
    return result(BOOT_ACTIONS.OFFLINE, { reason: "server_unavailable" });
  }

  const block = session.block || null;
  switch (session.state) {
    case "signed_in":
      return result(BOOT_ACTIONS.ENTER_APP, { block, clearLegacyTokens: Boolean(hasLegacyTokens) });
    case "needs_registration":
      return result(BOOT_ACTIONS.REGISTRATION_CARD, { block });
    case "inactive":
      return result(BOOT_ACTIONS.INACTIVE_CARD, { block });
    default:
      break;
  }

  // signed_out
  if (!hasLegacyTokens) return result(BOOT_ACTIONS.LOGIN_CARD);
  if (upgradeAttempted) return result(BOOT_ACTIONS.LOGIN_CARD, { reason: "silent_upgrade_already_tried" });
  if (legacyRefresh === undefined) return result(BOOT_ACTIONS.REFRESH_LEGACY);
  if (legacyRefresh === "ok") {
    return result(BOOT_ACTIONS.SILENT_UPGRADE, { url: buildSilentLoginUrl(returnPath) });
  }
  if (legacyRefresh === "unreachable") {
    // 連不上 Logto：導過去也一樣失敗，先讓會友離線讀，恢復連線再說。
    return result(BOOT_ACTIONS.OFFLINE, { reason: "legacy_refresh_unreachable" });
  }
  return result(BOOT_ACTIONS.LOGIN_CARD, { reason: "legacy_refresh_rejected" });
}
