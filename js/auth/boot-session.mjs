// #738：開機查登入狀態＋舊使用者悄悄升級（有副作用的部分；判斷在 boot-state.mjs）。
//
// - GET /api/auth/session 一定帶 x-nlc-auth: 1（伺服器的 CSRF 檢查，server/auth/handlers.mjs）。
// - 舊 Logto token 只透過現有的 auth.refreshTokens() 續期一次（跨分頁鎖、輪替保護都在那裡）。
// - 續期成功：先寫 sessionStorage 標記，再整頁導去 /api/auth/login?returnTo=…；標記寫不進去就不導，
//   免得無限導向。
// - 新 session 確認 signed_in 之後才清舊的 nlc_* token。
//
// 還沒接進 js/app.js／js/db.js（等 #737 的短效票上線一起接）。

import { BOOT_ACTIONS, currentReturnPath, decideBootAction } from "./boot-state.mjs";

export const AUTH_SESSION_URL = "/api/auth/session";
export const AUTH_CSRF_HEADER = "x-nlc-auth";
export const SILENT_UPGRADE_GUARD_KEY = "nlc_auth_silent_upgrade_tried";
export const SESSION_FETCH_TIMEOUT_MS = 8000;

// 跟 js/auth.js 的 _clearStoredTokens() 清的一樣：舊版登入憑證與跟著它的快取。
// 身分快照（offline_trusted_identity）、閱讀資料不在裡面。
export const LEGACY_TOKEN_KEYS = Object.freeze([
  "nlc_access_token",
  "nlc_id_token",
  "nlc_refresh_token",
  "nlc_token_expires_at",
  "nlc_member_context",
  "nlc_supabase_access_token",
  "nlc_supabase_expires_at",
  "nlc_supabase_profile",
  "nlc_edge_session_expires_at",
  "nlc_profile_locked_fields"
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
 *   | { ok: false, reason: "network" } | { ok: false, reason: "server", status: number }>}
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

/**
 * 伺服器說 signed_out、手上有舊 token 時呼叫：續期一次，成功就悄悄整頁導去登入。
 * @returns {Promise<{ action: string, url?: string, reason?: string }>}
 */
export async function attemptSilentUpgrade({
  auth,
  sessionStorage,
  location,
  navigate = defaultNavigate,
  session = { ok: true, state: "signed_out" }
} = {}) {
  const context = {
    online: true,
    session,
    hasLegacyTokens: true,
    upgradeAttempted: hasTriedSilentUpgrade(sessionStorage),
    returnPath: currentReturnPath(location)
  };
  let decision = decideBootAction(context);
  if (decision.action === BOOT_ACTIONS.REFRESH_LEGACY) {
    decision = decideBootAction({ ...context, legacyRefresh: await refreshLegacyOnce(auth) });
  }
  if (decision.action !== BOOT_ACTIONS.SILENT_UPGRADE) return decision;

  try {
    sessionStorage.setItem(SILENT_UPGRADE_GUARD_KEY, String(Date.now()));
  } catch (_) {
    // 記不住「導過了」就不能導：回來會再導一次，變成無限導向。
    return { ...decision, action: BOOT_ACTIONS.LOGIN_CARD, url: undefined, reason: "silent_upgrade_guard_unavailable" };
  }
  if (!hasTriedSilentUpgrade(sessionStorage)) {
    return { ...decision, action: BOOT_ACTIONS.LOGIN_CARD, url: undefined, reason: "silent_upgrade_guard_unavailable" };
  }
  navigate(decision.url);
  return decision;
}

/**
 * 整段開機：查狀態 →（必要時）悄悄升級 → 回傳要做的事。
 * signed_in 時順便清掉舊 token。卡片怎麼畫交給呼叫端（文案見 boot-copy.mjs）。
 */
export async function resolveBootAction({
  online = typeof navigator !== "undefined" ? navigator.onLine !== false : true,
  fetchImpl,
  auth,
  localStorage,
  sessionStorage,
  location,
  navigate = defaultNavigate
} = {}) {
  const legacy = hasLegacyTokens(localStorage);
  const context = {
    online,
    session: online ? await fetchAuthSession({ fetchImpl }) : null,
    hasLegacyTokens: legacy,
    upgradeAttempted: hasTriedSilentUpgrade(sessionStorage),
    returnPath: currentReturnPath(location)
  };
  const decision = decideBootAction(context);

  if (decision.action === BOOT_ACTIONS.REFRESH_LEGACY) {
    return attemptSilentUpgrade({ auth, sessionStorage, location, navigate, session: context.session });
  }
  if (decision.clearLegacyTokens) clearLegacyTokens(localStorage);
  return decision;
}
