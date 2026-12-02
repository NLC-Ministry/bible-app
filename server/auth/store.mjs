// #736 app_sessions 的讀寫：一律走 service_role 專用的 SQL 函式（supabase/migrations/*_app_sessions.sql）。
const RPC_TIMEOUT_MS = 6000;

/**
 * 新版 Secret key（sb_secret_…）不是 JWT，只能放 apikey；放進 Authorization: Bearer 會被當成 JWT 拒絕（Invalid JWT）。
 * 舊版 service_role（JWT）兩個標頭都放。
 */
export function serviceRoleHeaders(key) {
  const headers = { apikey: key, "Content-Type": "application/json", Accept: "application/json" };
  if (!String(key).startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  return headers;
}

export function createSessionStore(config, fetchImpl = fetch) {
  async function rpc(name, args) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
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

  return {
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
    }
  };
}
