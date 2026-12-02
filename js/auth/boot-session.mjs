// #738：開機查登入狀態＋舊使用者悄悄升級（有副作用的部分；判斷在 boot-state.mjs）。
//
// - GET /api/auth/session 一定帶 x-nlc-auth: 1（伺服器的 CSRF 檢查，server/auth/handlers.mjs）。
// - 會員狀態和短效票同時問（一次來回），票同時說明新登入有沒有開（js/auth/app-ticket.mjs）。
// - 舊 Logto token 只透過現有的 auth.refreshTokens() 續期一次（跨分頁鎖、輪替保護都在那裡）。
// - 續期成功：先寫 sessionStorage 標記，再整頁導去 /api/auth/login?returnTo=…；標記寫不進去就不導，
//   免得無限導向。
// - 舊 token 在第一次用短效票跟 Edge Function 同步成功後才清（auth.retireLegacyTokens，db.js 呼叫）。

import { BOOT_ACTIONS, currentReturnPath, decideBootAction } from "./boot-state.mjs";

export const AUTH_SESSION_URL = "/api/auth/session";
export const AUTH_CSRF_HEADER = "x-nlc-auth";
export const SILENT_UPGRADE_GUARD_KEY = "nlc_auth_silent_upgrade_tried";
export const SESSION_FETCH_TIMEOUT_MS = 8000;
// 開機時等這麼久就不等了（當成連不上，走舊路徑或離線），不讓第一個畫面卡住。
export const BOOT_AUTH_TIMEOUT_MS = 4000;

// 舊版 SPA 的 Logto 登入憑證（auth.keys 的 accessToken／idToken／refreshToken／expiresAt）。
// 會員資料快取（nlc_supabase_profile、nlc_profile_locked_fields…）、身分快照、閱讀資料都不在裡面。
export const LEGACY_TOKEN_KEYS = Object.freeze([
  "nlc_access_token",
  "nlc_id_token",
  "nlc_refresh_token",
  "nlc_token_expires_at"
]);

function safeGet(storage, key) {
  try {
    return storage && typeof storage.getItem === "function" ? storage.getItem(key) : null;
  } catch (_) {
    return null;
  }
}

/**
 * 問伺服器「我是什麼狀態」。
 * @returns {Promise<{ ok: true, state: string, block?: object|null, profile_id?: string,
 *   member_checked_at?: string|null, idle_expires_at?: string, absolute_expires_at?: string }
 *   | { ok: false, reason: "network" } | { ok: false, reason: "server", status: number }
 *   | { ok: false, reason: "missing", status: number }>}  missing＝/api/auth 不存在（本機開發）
 */
export async function fetchAuthSession({
  fetchImpl = typeof fetch === "function" ? fetch : null,
  timeoutMs = SESSION_FETCH_TIMEOUT_MS
} = {}) {
  if (typeof fetchImpl !== "function") return { ok: false, reason: "network" };
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetchImpl(AUTH_SESSION_URL, {
      method: "GET",
      headers: { [AUTH_CSRF_HEADER]: "1", Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (_) {
    if (timer) clearTimeout(timer);
    return { ok: false, reason: "network" };
  }
  if (timer) clearTimeout(timer);

  // 只有 200 才算伺服器給了答案；403（標頭被擋）、5xx 都不能當成登出。
  if (response && (response.status === 404 || response.status === 405)) {
    return { ok: false, reason: "missing", status: response.status };
  }
  if (!response || response.status !== 200) {
    return { ok: false, reason: "server", status: response ? response.status : 0 };
  }
  let body;
  try {
    body = await response.json();
  } catch (_) {
    return { ok: false, reason: "server", status: response.status };
  }
  if (!body || typeof body.state !== "string") return { ok: false, reason: "server", status: response.status };
  return { ok: true, ...body };
}

export function hasLegacyTokens(storage) {
  return Boolean(safeGet(storage, "nlc_refresh_token") || safeGet(storage, "nlc_access_token"));
}

export function clearLegacyTokens(storage) {
  if (!storage || typeof storage.removeItem !== "function") return;
  for (const key of LEGACY_TOKEN_KEYS) {
    try {
      storage.removeItem(key);
    } catch (_) {
      // 清不掉就算了：下次開機 signed_in 會再清一次
    }
  }
}

export function hasTriedSilentUpgrade(sessionStorage) {
  return Boolean(safeGet(sessionStorage, SILENT_UPGRADE_GUARD_KEY));
}

/**
 * 用現有的 auth.refreshTokens() 續期一次。
 * true＝成功、false＝Logto 明確拒絕、null／例外＝連不上。
 * @returns {Promise<"ok"|"rejected"|"unreachable">}
 */
export async function refreshLegacyOnce(auth) {
  if (!auth || typeof auth.refreshTokens !== "function") return "unreachable";
  try {
    const refreshed = await auth.refreshTokens();
    if (refreshed === true) return "ok";
    if (refreshed === false) return "rejected";
    return "unreachable";
  } catch (_) {
    return "unreachable";
  }
}

function defaultNavigate(url) {
  window.location.assign(url);
}

const SIGNED_OUT_SESSION = Object.freeze({ ok: true, state: "signed_out" });
const SIGNED_OUT_TICKET = Object.freeze({ ok: false, reason: "signed_out" });

/**
 * 新登入已經開了、伺服器說 signed_out、手上有舊 token 時呼叫：續期一次，成功就悄悄整頁導去登入。
 * @returns {Promise<{ action: string, url?: string, reason?: string }>}
 */
export async function attemptSilentUpgrade({
  auth,
  sessionStorage,
  location,
  navigate = defaultNavigate,
  session = SIGNED_OUT_SESSION,
  ticket = SIGNED_OUT_TICKET
} = {}) {
  const context = {
    online: true,
    session,
    ticket,
    hasLegacyTokens: true,
    upgradeAttempted: hasTriedSilentUpgrade(sessionStorage),
    returnPath: currentReturnPath(location)
  };
  let decision = decideBootAction(context);
  if (decision.action === BOOT_ACTIONS.REFRESH_LEGACY) {
    decision = decideBootAction({ ...context, legacyRefresh: await refreshLegacyOnce(auth) });
  }
  if (decision.action !== BOOT_ACTIONS.SILENT_UPGRADE) return decision;

  const guardUnavailable = {
    ...decision,
    action: BOOT_ACTIONS.LEGACY,
    url: undefined,
    reason: "silent_upgrade_guard_unavailable"
  };
  try {
    sessionStorage.setItem(SILENT_UPGRADE_GUARD_KEY, String(Date.now()));
  } catch (_) {
    // 記不住「導過了」就不能導：回來會再導一次，變成無限導向。續期剛成功，舊路徑可以用。
    return guardUnavailable;
  }
  if (!hasTriedSilentUpgrade(sessionStorage)) return guardUnavailable;
  navigate(decision.url);
  return decision;
}

/**
 * 整段開機：同時查會員狀態和短效票 →（必要時）悄悄升級 → 回傳要做的事（見 decideBootAction）。
 * 卡片怎麼畫、要不要啟用短效票交給呼叫端（db.js）。
 */
export async function resolveBootAction({
  online = typeof navigator !== "undefined" ? navigator.onLine !== false : true,
  fetchImpl,
  ticketClient,
  auth,
  localStorage,
  sessionStorage,
  location,
  navigate = defaultNavigate,
  timeoutMs = BOOT_AUTH_TIMEOUT_MS
} = {}) {
  const context = {
    online,
    hasLegacyTokens: hasLegacyTokens(localStorage),
    upgradeAttempted: hasTriedSilentUpgrade(sessionStorage),
    returnPath: currentReturnPath(location)
  };
  if (!online) return decideBootAction(context);

  const [session, ticket] = await Promise.all([
    fetchAuthSession({ fetchImpl, timeoutMs }),
    ticketClient && typeof ticketClient.getTicket === "function"
      ? ticketClient.getTicket().catch(() => ({ ok: false, reason: "unavailable" }))
      : Promise.resolve({ ok: false, reason: "not_configured" })
  ]);
  const decision = decideBootAction({ ...context, session, ticket });
  if (decision.action === BOOT_ACTIONS.REFRESH_LEGACY) {
    return attemptSilentUpgrade({ auth, sessionStorage, location, navigate, session, ticket });
  }
  return { ...decision, session };
}
