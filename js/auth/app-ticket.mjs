// #738：向 POST /api/auth/token 拿 10 分鐘短效票（#737）給 Edge Function 用。
//
// - 票只放記憶體；剩不到 RENEW_BEFORE_MS 就換新的（到期前換）。
// - 同一頁同時要票的人共用一個請求。
// - 結果分四種，呼叫端各自處理：
//     ok            拿到票
//     signed_out    401：伺服器說沒登入（只有這種才可以叫會友登入）
//     not_configured 503 ticket_not_configured，或端點不存在（404/405，本機開發）：新登入還沒開，走舊路徑
//     unavailable   其他（網路、逾時、5xx、403）：暫時拿不到，不能當成登出
//
// 每個請求都帶 x-nlc-auth: 1（伺服器的 CSRF 檢查）。

// 這台裝置用新登入（伺服器保管的 session，HttpOnly cookie 讀不到）的標記，值是 { profileId, since }。
// 有它就算登入中（同舊版「手上有 refresh token」），資料請求向 /api/auth/token 拿短效票。
// 它不是憑證，票只放記憶體。/api/auth/token 說登出、新登入被關掉、或登出時清掉（auth.js）。
export const APP_SESSION_KEY = "nlc_app_session";

export function hasAppSessionFlag(storage) {
  try {
    return Boolean(storage && storage.getItem(APP_SESSION_KEY));
  } catch (_) {
    return false;
  }
}

export const AUTH_TOKEN_URL = "/api/auth/token";
export const AUTH_LOGOUT_URL = "/api/auth/logout";
export const AUTH_CSRF_HEADER = "x-nlc-auth";
export const RENEW_BEFORE_MS = 60 * 1000;
export const TICKET_FETCH_TIMEOUT_MS = 8000;

// 每次請求時才取全域 fetch（不在建立時抓住）：別的程式包裝過 fetch 也照樣用到。
function defaultFetch(...args) {
  return fetch(...args);
}

async function postWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetchImpl(url, {
      method: "POST",
      headers: { [AUTH_CSRF_HEADER]: "1", Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {})
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readTicketResponse(response, now) {
  if (!response) return { ok: false, reason: "unavailable" };
  if (response.status === 401) return { ok: false, reason: "signed_out" };
  if (response.status === 404 || response.status === 405) return { ok: false, reason: "not_configured" };
  const body = await response.json().catch(() => null);
  // ticket_not_configured：沒設簽票金鑰；auth_not_configured：/api/auth 整個還沒設定（例如正式站上線前）
  if (response.status === 503 && (body?.error === "ticket_not_configured" || body?.error === "auth_not_configured")) {
    return { ok: false, reason: "not_configured" };
  }
  if (response.status !== 200 || !body || typeof body.ticket !== "string" || !body.ticket) {
    return { ok: false, reason: "unavailable", status: response.status };
  }
  // 到期時間用本機時鐘＋expires_in 算：裝置時鐘跟伺服器差很多時，伺服器的 expires_at 會讓票
  // 一直被當成過期（每次都重要）或過期了還在用（每次都 401）。expires_in 沒給才用 expires_at。
  const expiresIn = Number(body.expires_in);
  const parsedExpiry = Date.parse(body.expires_at || "");
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? now + expiresIn * 1000
    : (Number.isFinite(parsedExpiry) ? parsedExpiry : now);
  return { ok: true, ticket: body.ticket, expiresAt, profileId: body.profile_id || null };
}

/**
 * @param {{ fetchImpl?: Function, now?: () => number, renewBeforeMs?: number, timeoutMs?: number }} [options]
 */
export function createAppTicketClient({
  fetchImpl = defaultFetch,
  now = () => Date.now(),
  renewBeforeMs = RENEW_BEFORE_MS,
  timeoutMs = TICKET_FETCH_TIMEOUT_MS
} = {}) {
  let current = null; // { ticket, expiresAt, profileId }
  let inFlight = null;

  function fresh() {
    return current && current.expiresAt - now() > renewBeforeMs ? current : null;
  }

  async function request(requestTimeoutMs) {
    if (typeof fetchImpl !== "function") return { ok: false, reason: "unavailable" };
    let response;
    try {
      response = await postWithTimeout(fetchImpl, AUTH_TOKEN_URL, requestTimeoutMs);
    } catch (_) {
      return { ok: false, reason: "unavailable" };
    }
    const result = await readTicketResponse(response, now());
    if (result.ok) current = { ticket: result.ticket, expiresAt: result.expiresAt, profileId: result.profileId };
    else if (result.reason === "signed_out" || result.reason === "not_configured") current = null;
    return result;
  }

  return {
    /**
     * force：不用手上的票（Edge Function 剛拒絕它），一定換一張。
     * timeoutMs：這次最多等多久（開機用較短的）；共用進行中的請求時，等到時間就先回 unavailable。
     */
    async getTicket({ force = false, timeoutMs: waitMs = timeoutMs } = {}) {
      if (force) current = null;
      const held = fresh();
      if (held) return { ok: true, ...held };
      if (!inFlight) {
        inFlight = request(waitMs).finally(() => { inFlight = null; });
      }
      if (waitMs >= timeoutMs) return inFlight;
      let timer;
      const gaveUp = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: "unavailable" }), waitMs);
      });
      return Promise.race([inFlight, gaveUp]).finally(() => clearTimeout(timer));
    },
    /** 手上還能用的票（不發請求）。 */
    peek() {
      const held = fresh();
      return held ? held.ticket : null;
    },
    clear() {
      current = null;
    }
  };
}

/**
 * 登出：撤銷伺服器的 session、清 cookie。失敗不擋登出，但回 false 讓呼叫端記下「登出待完成」。
 * 回 true＝撤銷了，或伺服器根本沒有新登入（/api/auth 不存在、還沒設定），沒有 session 可撤銷。
 */
export async function postAuthLogout({ fetchImpl = defaultFetch, timeoutMs = 4000 } = {}) {
  if (typeof fetchImpl !== "function") return false;
  try {
    const response = await postWithTimeout(fetchImpl, AUTH_LOGOUT_URL, timeoutMs);
    if (!response) return false;
    if (response.ok || response.status === 404 || response.status === 405) return true;
    if (response.status === 503) {
      const body = await response.json().catch(() => null);
      return body?.error === "auth_not_configured";
    }
    return false;
  } catch (_) {
    return false;
  }
}

// 登出時伺服器沒撤銷成功（離線、逾時）的標記：HttpOnly cookie 還在，下次開機先重送登出，
// 送不成功就不信伺服器的 signed_in（共用裝置上不能自己登回去）。重新登入或登出成功時清掉。
export const AUTH_LOGOUT_PENDING_KEY = "nlc_auth_logout_pending";

export function hasPendingLogout(storage) {
  try {
    return Boolean(storage && storage.getItem(AUTH_LOGOUT_PENDING_KEY));
  } catch (_) {
    return false;
  }
}

export function setPendingLogout(storage, now = Date.now()) {
  try {
    storage.setItem(AUTH_LOGOUT_PENDING_KEY, String(now));
  } catch (_) {
    // 存不了：無法保證，盡力而為
  }
}

export function clearPendingLogout(storage) {
  try {
    storage.removeItem(AUTH_LOGOUT_PENDING_KEY);
  } catch (_) {
    // 清不掉：下次開機再重送一次登出，無害
  }
}
