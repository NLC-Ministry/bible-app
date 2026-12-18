// #738：開機狀態機（純函式）。開機問 GET /api/auth/session（會員狀態）和 POST /api/auth/token（短效票），
// 依結果決定要做的一件事。
//
// 規則：
// - 裝置離線、伺服器 5xx、網路錯誤、看不懂的回應：走舊路徑（它自己會離線讀、需要時顯示登入卡）；
//   只有確定這台裝置用過新登入（身分快照是 profile:…）才用離線模式——那種人叫他登入舊版沒有用。
// - 新登入還沒開（/api/auth 回 503 ticket_not_configured／auth_not_configured，或 /api/auth 不存在）：
//   走舊路徑（auth.js），過渡期到 #739 為止。結果標 newLoginOff，呼叫端會記一段時間，不用每次開機都問。
// - signed_in 進 App；needs_registration／inactive 各一張卡（不是登入卡）。
// - signed_out 而且還有舊的 Logto token（舊版 SPA 登入）：先用舊路徑續期一次；
//   續期成功代表 Logto 的登入狀態還在，整頁導去 /api/auth/login，Logto 會自動放行。
//   同一個分頁只導一次（sessionStorage 標記），失敗後隔一段時間才再試（localStorage，見 boot-session.mjs）；
//   導過了回來還是 signed_out，就讓舊路徑接手（舊 token 可能還能用）。
// - 舊 token 不在這裡清：等第一次用短效票跟 Edge Function 同步成功（db.js → auth.retireLegacyTokens）。

export const BOOT_ACTIONS = Object.freeze({
  ENTER_APP: "enter_app",
  LOGIN_CARD: "login_card",
  REGISTRATION_CARD: "registration_card",
  INACTIVE_CARD: "inactive_card",
  SILENT_UPGRADE: "silent_upgrade",
  OFFLINE: "offline",
  // 用舊的 auth.js 路徑開機（新登入還沒開、或暫時用不了而手上有舊 token）。
  LEGACY: "legacy",
  // 中間步驟：呼叫端去拿票（ticket）／用舊路徑續期一次（legacyRefresh），帶著結果再問一次。
  FETCH_TICKET: "fetch_ticket",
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

/**
 * 登入網址。悄悄升級不帶 prompt，讓 Logto 在登入狀態還在時直接放行；
 * 換帳號（#615）帶 prompt=login，要 Logto 顯示登入頁。
 */
export function buildLoginUrl(returnPath, { prompt = "" } = {}) {
  const base = `${LOGIN_PATH}?returnTo=${encodeURIComponent(sanitizeReturnPath(returnPath))}`;
  const loginUrl = prompt === "login" ? `${base}&prompt=login` : base;
  if (typeof window === "undefined") return loginUrl;
  const standalone = window.navigator?.standalone || window.matchMedia?.("(display-mode: standalone)")?.matches;
  return `${loginUrl}&app=${standalone ? "standalone" : "browser"}`;
}

export function buildSilentLoginUrl(returnPath) {
  return buildLoginUrl(returnPath);
}

const KNOWN_STATES = new Set(["signed_in", "signed_out", "needs_registration", "inactive"]);
const STATE_ACTIONS = {
  signed_in: BOOT_ACTIONS.ENTER_APP,
  needs_registration: BOOT_ACTIONS.REGISTRATION_CARD,
  inactive: BOOT_ACTIONS.INACTIVE_CARD
};

function result(action, extra = {}) {
  return { action, block: null, useAppSession: false, profileId: null, ...extra };
}

/**
 * @param {object} input
 * @param {boolean} input.online              navigator.onLine
 * @param {object|null} input.session         fetchAuthSession()：{ ok: true, state, block, profile_id, ... } 或 { ok: false, reason }
 * @param {object} [input.ticket]             app-ticket getTicket()：{ ok: true, ticket, profileId } 或 { ok: false, reason }；還沒問就不給
 * @param {boolean} input.hasLegacyTokens     localStorage 還有舊的 nlc_* Logto token
 * @param {boolean} input.upgradeAttempted    這個分頁已經悄悄導過一次，或上次失敗還在等待重試
 * @param {boolean} [input.wasOnAppSession]   這台裝置用過新登入（連不上時用離線模式，而不是舊路徑）
 * @param {"ok"|"rejected"|"unreachable"} [input.legacyRefresh]  舊路徑續期的結果；還沒續就不給
 * @param {string} [input.returnPath]         目前頁面（currentReturnPath）
 * @returns {{ action: string, block: object|null, useAppSession: boolean, profileId: string|null,
 *   loginAvailable?: boolean, newLoginOff?: boolean, reason?: string, url?: string }}
 *   useAppSession：資料請求改用短效票（auth.activateAppSession）。
 *   loginAvailable：新登入（/api/auth/login）可以用，登入按鈕走它。
 */
export function decideBootAction({
  online = true,
  session = null,
  ticket,
  hasLegacyTokens = false,
  upgradeAttempted = false,
  wasOnAppSession = false,
  legacyRefresh,
  returnPath = "/"
} = {}) {
  // 問不出答案：有舊 token、或沒有證據用過新登入 → 舊路徑；確定用過新登入又沒有舊 token → 離線
  const fallback = (reason) => (hasLegacyTokens || !wasOnAppSession
    ? result(BOOT_ACTIONS.LEGACY, { reason })
    : result(BOOT_ACTIONS.OFFLINE, { reason }));

  if (!online) return fallback("device_offline");
  if (session && session.ok === false && (session.reason === "missing" || session.reason === "not_configured")) {
    return result(BOOT_ACTIONS.LEGACY, { reason: "auth_api_not_configured", newLoginOff: true });
  }
  if (!session || session.ok !== true || !KNOWN_STATES.has(session.state)) return fallback("server_unavailable");
  if (!ticket) return result(BOOT_ACTIONS.FETCH_TICKET);

  if (ticket.reason === "not_configured") {
    return result(BOOT_ACTIONS.LEGACY, { reason: "ticket_not_configured", newLoginOff: true });
  }

  const profileId = session.profile_id || ticket.profileId || null;
  const block = session.block || null;
  const signedOut = session.state === "signed_out" || ticket.reason === "signed_out";

  if (!signedOut) {
    const action = STATE_ACTIONS[session.state];
    if (ticket.ok) return result(action, { block, useAppSession: true, profileId, loginAvailable: true });
    // 有新 session 但這次拿不到票（暫時的）：手上有舊 token 就先用舊的；沒有就用新 session，
    // 之後要票再失敗會走離線（不會叫登入）。
    if (hasLegacyTokens) return result(BOOT_ACTIONS.LEGACY, { reason: "ticket_unavailable" });
    return result(action, { block, useAppSession: true, profileId, loginAvailable: true, reason: "ticket_unavailable" });
  }

  // signed_out
  if (ticket.ok) {
    // 兩個請求之間剛好在別的分頁登入了：票說了算
    return result(BOOT_ACTIONS.ENTER_APP, { useAppSession: true, profileId, loginAvailable: true });
  }
  if (ticket.reason !== "signed_out") {
    // 問不出新登入能不能用：舊路徑（沒有 token 時它會顯示舊的登入卡，本來就是登出狀態）
    return result(BOOT_ACTIONS.LEGACY, { reason: "ticket_unavailable" });
  }
  if (!hasLegacyTokens) return result(BOOT_ACTIONS.LOGIN_CARD, { loginAvailable: true });
  if (upgradeAttempted) {
    return result(BOOT_ACTIONS.LEGACY, { loginAvailable: true, reason: "silent_upgrade_already_tried" });
  }
  if (legacyRefresh === undefined) return result(BOOT_ACTIONS.REFRESH_LEGACY, { loginAvailable: true });
  if (legacyRefresh === "ok") {
    return result(BOOT_ACTIONS.SILENT_UPGRADE, { loginAvailable: true, url: buildSilentLoginUrl(returnPath) });
  }
  if (legacyRefresh === "unreachable") {
    // 連不上 Logto：導過去也一樣失敗，舊路徑會先讓會友離線讀
    return result(BOOT_ACTIONS.LEGACY, { loginAvailable: true, reason: "legacy_refresh_unreachable" });
  }
  return result(BOOT_ACTIONS.LOGIN_CARD, { loginAvailable: true, reason: "legacy_refresh_rejected" });
}
