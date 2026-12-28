// #738：開機查登入狀態＋舊使用者悄悄升級（有副作用的部分；判斷在 boot-state.mjs）。
//
// - GET /api/auth/session 一定帶 x-nlc-auth: 1（伺服器的 CSRF 檢查，server/auth/handlers.mjs）。
// - 會員狀態和短效票同時問（一次來回，兩個都最多等 BOOT_AUTH_TIMEOUT_MS），票同時說明新登入有沒有開。
// - 新登入沒開（503 *_not_configured、/api/auth 不存在）記 NEW_LOGIN_OFF_TTL_MS：這段時間開機不再問。
// - 舊 Logto token 只透過現有的 auth.refreshTokens() 續期一次（跨分頁鎖、輪替保護都在那裡）。
// - 續期成功：先寫「這個分頁導過了」（sessionStorage）和「升級中、失敗要等多久」（localStorage），
//   再整頁導去 /api/auth/login?returnTo=…；任一寫不進去就不導，免得無限導向。
//   成功回來由 auth.activateAppSession 清掉；失敗（/?auth_error=…、在 Logto 頁放棄）就照退避時間等。
// - 舊 token 在啟用新登入時清掉（auth.activateAppSession）。

import { clearPendingLogout } from "./app-ticket.mjs";
import { BOOT_ACTIONS, currentReturnPath, decideBootAction, isProfileMismatch } from "./boot-state.mjs";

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

function readJson(storage, key) {
  try {
    const value = JSON.parse(safeGet(storage, key) || "null");
    return value && typeof value === "object" ? value : null;
  } catch (_) {
    return null;
  }
}

function writeJson(storage, key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
    return safeGet(storage, key) !== null;
  } catch (_) {
    return false;
  }
}

function removeKey(storage, key) {
  try {
    storage?.removeItem?.(key);
  } catch (_) {
    // 清不掉就算了
  }
}

/**
 * 問伺服器「我是什麼狀態」。
 * @returns {Promise<{ ok: true, state: string, block?: object|null, profile_id?: string,
 *   member_checked_at?: string|null, idle_expires_at?: string, absolute_expires_at?: string }
 *   | { ok: false, reason: "network" } | { ok: false, reason: "server", status: number }
 *   | { ok: false, reason: "missing", status: number }
 *   | { ok: false, reason: "not_configured", status: 503 }>}
 *   missing＝/api/auth 不存在（本機開發）；not_configured＝/api/auth 還沒設定（例如正式站上線前）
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
  if (response && response.status === 503) {
    const errorBody = await response.json().catch(() => null);
    if (errorBody?.error === "auth_not_configured") return { ok: false, reason: "not_configured", status: 503 };
    return { ok: false, reason: "server", status: 503 };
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
      // 清不掉就算了：下次啟用新登入會再清一次
    }
  }
}

export function hasTriedSilentUpgrade(sessionStorage) {
  return Boolean(safeGet(sessionStorage, SILENT_UPGRADE_GUARD_KEY));
}

// ── 悄悄升級的退避（localStorage，跨分頁、跨 PWA 冷啟動）──────────────────────────
// 每次導向前先記下「第幾次、在那之前不再試」；成功回來就清掉，所以留著的就是失敗（或在 Logto 頁放棄）。
export const SILENT_UPGRADE_MARKER_KEY = "nlc_auth_silent_upgrade";
const HOUR_MS = 60 * 60 * 1000;
export const SILENT_UPGRADE_BACKOFF_MS = Object.freeze([HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS, 72 * HOUR_MS]);

export function silentUpgradeBackoffMs(attempt) {
  const index = Math.min(Math.max(1, attempt), SILENT_UPGRADE_BACKOFF_MS.length) - 1;
  return SILENT_UPGRADE_BACKOFF_MS[index];
}

export function isSilentUpgradeBlocked(storage, now = Date.now()) {
  const marker = readJson(storage, SILENT_UPGRADE_MARKER_KEY);
  return Boolean(marker && Number(marker.retryAfter) > now);
}

/** 導向前呼叫；寫不進去回 false（不能導）。 */
export function recordSilentUpgradeStart(storage, now = Date.now()) {
  const previous = readJson(storage, SILENT_UPGRADE_MARKER_KEY);
  const attempt = Math.max(0, Number(previous?.attempt) || 0) + 1;
  return writeJson(storage, SILENT_UPGRADE_MARKER_KEY, {
    attempt,
    startedAt: now,
    retryAfter: now + silentUpgradeBackoffMs(attempt),
    lastError: null
  });
}

/** 登入回呼失敗會導回 /?auth_error=<代碼>：記在退避標記上（之後查問題用）。 */
export function recordSilentUpgradeError(storage, code) {
  const marker = readJson(storage, SILENT_UPGRADE_MARKER_KEY);
  if (!marker || !code) return;
  writeJson(storage, SILENT_UPGRADE_MARKER_KEY, { ...marker, lastError: String(code).slice(0, 64) });
}

export function clearSilentUpgradeMarker(storage) {
  removeKey(storage, SILENT_UPGRADE_MARKER_KEY);
}

// ── 新登入沒開：記一段時間，舊版會友開機不用每次多等兩個請求 ─────────────────────
export const NEW_LOGIN_OFF_KEY = "nlc_auth_new_login_off";
export const NEW_LOGIN_OFF_TTL_MS = 6 * HOUR_MS;

export function isNewLoginOffCached(storage, now = Date.now()) {
  const value = readJson(storage, NEW_LOGIN_OFF_KEY);
  const until = Number(value?.until);
  // 超過 TTL 的未來時間（裝置時鐘被調過）不算
  return Number.isFinite(until) && until > now && until - now <= NEW_LOGIN_OFF_TTL_MS;
}

export function rememberNewLoginOff(storage, now = Date.now()) {
  writeJson(storage, NEW_LOGIN_OFF_KEY, { until: now + NEW_LOGIN_OFF_TTL_MS });
}

export function forgetNewLoginOff(storage) {
  removeKey(storage, NEW_LOGIN_OFF_KEY);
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
  localStorage,
  sessionStorage,
  location,
  navigate = defaultNavigate,
  session = SIGNED_OUT_SESSION,
  ticket = SIGNED_OUT_TICKET,
  now = Date.now()
} = {}) {
  const context = {
    online: true,
    session,
    ticket,
    hasLegacyTokens: true,
    upgradeAttempted: hasTriedSilentUpgrade(sessionStorage) || isSilentUpgradeBlocked(localStorage, now),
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
    sessionStorage.setItem(SILENT_UPGRADE_GUARD_KEY, String(now));
  } catch (_) {
    // 記不住「導過了」就不能導：回來會再導一次，變成無限導向。續期剛成功，舊路徑可以用。
    return guardUnavailable;
  }
  if (!hasTriedSilentUpgrade(sessionStorage)) return guardUnavailable;
  // 失敗了也要記得等多久再試：sessionStorage 在每次 PWA 冷啟動、每個新分頁都是空的
  if (!recordSilentUpgradeStart(localStorage, now)) return guardUnavailable;
  // 手上的舊 token 是登出之後才登入的：補送登出的標記不再需要（留著會把升級後的新 session 登出）
  clearPendingLogout(localStorage);
  navigate(decision.url);
  return decision;
}

/**
 * 整段開機：同時查會員狀態和短效票 →（必要時）悄悄升級 → 回傳要做的事（見 decideBootAction）。
 * 卡片怎麼畫、要不要啟用短效票交給呼叫端（db.js）。
 *
 * pendingLogout：上次登出時伺服器沒撤銷成功（離線）。伺服器說 signed_in 也不能信，當成登出。
 * justSignedIn：剛從登入頁成功回來（#798）。一定實際問一次伺服器；登出還沒撤銷成功時不算。
 * allowSilentUpgrade：false＝這次不自動導去登入（從 LINE 轉不出去、還在內建瀏覽器裡，#798）。
 * wasOnAppSession：這台裝置用過新登入（連不上時離線讀，而不是走舊路徑）。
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
  timeoutMs = BOOT_AUTH_TIMEOUT_MS,
  pendingLogout = false,
  wasOnAppSession = false,
  justSignedIn = false,
  allowSilentUpgrade = true,
  now = Date.now()
} = {}) {
  const context = {
    online,
    justSignedIn: justSignedIn && !pendingLogout,
    hasLegacyTokens: hasLegacyTokens(localStorage),
    upgradeAttempted: !allowSilentUpgrade || hasTriedSilentUpgrade(sessionStorage) || isSilentUpgradeBlocked(localStorage, now),
    wasOnAppSession,
    returnPath: currentReturnPath(location)
  };
  if (!online) return decideBootAction(context);
  // 不久前才確認過新登入沒開：直接走舊路徑，不多等兩個請求
  if (!pendingLogout && !justSignedIn && isNewLoginOffCached(localStorage, now)) {
    return {
      ...decideBootAction({ ...context, session: { ok: false, reason: "not_configured" } }),
      cached: true
    };
  }

  let [session, ticket] = await Promise.all([
    fetchAuthSession({ fetchImpl, timeoutMs }),
    ticketClient && typeof ticketClient.getTicket === "function"
      ? Promise.resolve()
        .then(() => ticketClient.getTicket({ timeoutMs }))
        .catch(() => ({ ok: false, reason: "unavailable" }))
      : Promise.resolve({ ok: false, reason: "not_configured" })
  ]);
  if (!pendingLogout && isProfileMismatch(session, ticket)) {
    // 兩個請求之間在別的分頁換了帳號：兩個都重問一次（先狀態、後票），以現在的 cookie 為準
    session = await fetchAuthSession({ fetchImpl, timeoutMs });
    ticket = await Promise.resolve()
      .then(() => ticketClient.getTicket({ force: true, timeoutMs }))
      .catch(() => ({ ok: false, reason: "unavailable" }));
    // 只有「兩邊是同一個人」或「兩邊都說登出」才算數；其他（含這次問不到）都請他再試一次
    const samePerson = session.ok && ticket.ok && session.profile_id && session.profile_id === ticket.profileId;
    const bothSignedOut = session.ok && session.state === "signed_out" && ticket.reason === "signed_out";
    if (!samePerson && !bothSignedOut) {
      return { action: BOOT_ACTIONS.OFFLINE, block: null, useAppSession: false, profileId: null, reason: "profile_mismatch", session };
    }
  }
  if (pendingLogout) {
    if (session && session.ok === true) session = { ...session, state: "signed_out", block: null };
    if (ticket && ticket.ok) ticket = { ok: false, reason: "signed_out" };
  }
  const decision = decideBootAction({ ...context, session, ticket });
  if (decision.newLoginOff) rememberNewLoginOff(localStorage, now);
  else if (session && session.ok === true) forgetNewLoginOff(localStorage);
  if (decision.action === BOOT_ACTIONS.REFRESH_LEGACY) {
    return attemptSilentUpgrade({ auth, localStorage, sessionStorage, location, navigate, session, ticket, now });
  }
  return { ...decision, session };
}
