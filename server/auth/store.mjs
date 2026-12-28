// #736 app_sessions 的讀寫：一律走 service_role 專用的 SQL 函式（supabase/migrations/*_app_sessions.sql）。
const RPC_TIMEOUT_MS = 6000;
const FAILURE_TIMEOUT_MS = 800;
// 登入診斷會讓登入多等一下，上限要短
const ATTEMPT_TIMEOUT_MS = 500;
let earlyFailureWritePending = false;

/**
 * 新版 Secret key（sb_secret_…）不是 JWT，只能放 apikey；放進 Authorization: Bearer 會被當成 JWT 拒絕（Invalid JWT）。
 * 舊版 service_role（JWT）兩個標頭都放。
 */
export function serviceRoleHeaders(key) {
  const headers = { apikey: key, "Content-Type": "application/json", Accept: "application/json" };
  if (!String(key).startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  return headers;
}

export async function callServiceRoleRpc(config, name, args, { fetchImpl = fetch, timeoutMs = RPC_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: serviceRoleHeaders(config.serviceRoleKey),
      body: JSON.stringify(args),
      signal: controller.signal
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    if (!response.ok) {
      // 只帶 SQL 的錯誤代碼／訊息，不帶整包回應
      throw Object.assign(new Error(`rpc_${name}_failed`), { status: response.status, detail: body?.message || "" });
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

export function createSessionStore(config, fetchImpl = fetch) {
  const rpc = (name, args, timeoutMs) => callServiceRoleRpc(config, name, args, { fetchImpl, timeoutMs });
  return {
    async recordFailure({ code, detail, subHash, device, inApp, app }) {
      // 同一 Vercel 執行個體只留一筆進行中的早期拒絕寫入，尖峰時仍有 Vercel 日誌。
      const early = code.startsWith("logto_") || code === "flow_mismatch" || code === "flow_expired";
      if (early && earlyFailureWritePending) return;
      if (early) earlyFailureWritePending = true;
      try {
        await rpc("app_login_failure_record", {
          p_code: code,
          p_detail: detail,
          p_sub_hash: subHash,
          p_device: device,
          p_in_app: inApp,
          p_app_mode: app
        }, FAILURE_TIMEOUT_MS);
      } finally {
        if (early) earlyFailureWritePending = false;
      }
    },
    // #798 登入診斷（supabase/migrations/*_app_login_attempts.sql）
    async startAttempt({ id, trigger, app, device, inApp, cookiePresent, tokenHash, knownDevice, forcedPrompt }) {
      await rpc("app_login_attempt_start", {
        p_id: id,
        p_trigger: trigger,
        p_app_mode: app,
        p_device: device,
        p_in_app: inApp,
        p_cookie_present: cookiePresent,
        p_token_hash: tokenHash,
        p_known_device: knownDevice,
        p_forced_prompt: forcedPrompt
      }, ATTEMPT_TIMEOUT_MS);
    },
    async finishAttempt(id, result) {
      await rpc("app_login_attempt_finish", { p_id: id, p_result: result }, ATTEMPT_TIMEOUT_MS);
    },
    async create({ tokenHash, profileId, logtoSub, refreshTokenEnc, memberSnapshot, userAgent }) {
      const rows = await rpc("app_session_create", {
        p_token_hash: tokenHash,
        p_profile_id: profileId,
        p_logto_sub: logtoSub,
        p_refresh_token_enc: refreshTokenEnc,
        p_member_snapshot: memberSnapshot,
        p_user_agent: userAgent || null
      });
      return Array.isArray(rows) ? rows[0] || null : rows;
    },
    async touch(tokenHash) {
      const rows = await rpc("app_session_touch", { p_token_hash: tokenHash });
      return Array.isArray(rows) ? rows[0] || null : null;
    },
    async updateMember(sessionId, memberSnapshot, refreshTokenEnc) {
      await rpc("app_session_update_member", {
        p_session_id: sessionId,
        p_member_snapshot: memberSnapshot,
        p_refresh_token_enc: refreshTokenEnc
      });
    },
    async dropLogtoToken(sessionId) {
      await rpc("app_session_drop_logto_token", { p_session_id: sessionId });
    },
    async revoke(tokenHash, reason = "logout") {
      return rpc("app_session_revoke", { p_token_hash: tokenHash, p_reason: reason });
    },
    // #787 主畫面 App 用 LINE 登入（supabase/migrations/*_app_login_handoffs.sql）
    async storeHandoff({ challengeHash, approveTokenHash, profileId, logtoSub, refreshTokenEnc, memberSnapshot }) {
      return rpc("app_login_handoff_store", {
        p_challenge_hash: challengeHash,
        p_approve_token_hash: approveTokenHash,
        p_profile_id: profileId,
        p_logto_sub: logtoSub,
        p_refresh_token_enc: refreshTokenEnc,
        p_member_snapshot: memberSnapshot
      });
    },
    async getHandoff(approveTokenHash) {
      const rows = await rpc("app_login_handoff_get", { p_approve_token_hash: approveTokenHash });
      return Array.isArray(rows) ? rows[0] || null : null;
    },
    async approveHandoff(approveTokenHash, loginId) {
      return rpc("app_login_handoff_approve", { p_approve_token_hash: approveTokenHash, p_login_id: loginId });
    },
    async claimHandoff(challengeHash, tokenHash, userAgent) {
      return rpc("app_login_handoff_claim", {
        p_challenge_hash: challengeHash,
        p_token_hash: tokenHash,
        p_user_agent: userAgent || null
      });
    },
    // 登出時作廢：直接刪掉暫存的登入。刪除和 app_login_handoff_claim 搶同一個列鎖，兩種順序都安全：
    // 領取先完成 → 登出接著撤銷那個 session；刪除先完成 → 途中的領取找不到列，建不了 session。
    async cancelHandoff(challengeHash) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
      try {
        const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/app_login_handoffs?challenge_hash=eq.${encodeURIComponent(challengeHash)}`, {
          method: "DELETE",
          headers: { ...serviceRoleHeaders(config.serviceRoleKey), Prefer: "return=minimal" },
          signal: controller.signal
        });
        if (!response.ok) throw Object.assign(new Error("handoff_cancel_failed"), { status: response.status });
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
