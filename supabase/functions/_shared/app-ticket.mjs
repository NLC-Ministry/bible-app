// #737 登入改版 2/4：速讀自己簽發的 10 分鐘短效票（app ticket）。
//
// Vercel 的 POST /api/auth/token（server/auth/ticket.mjs）在 session 有效時用私鑰（ES256）簽一張票；
// Edge Function（nlc-data、nlc-session、recover-plan）用公鑰驗。票只放：
//   iss  APP_TICKET_ISSUER（分辨不是 Logto 的 token）
//   aud  NLC_APP_TICKET_AUDIENCE／AUTH_TICKET_AUDIENCE，預設 APP_TICKET_DEFAULT_AUDIENCE
//   sub  profiles.id（不是 Logto sub；Edge Function 不必再查 user_identities）
//   sid  app_sessions.id（撤銷用）
//   iat／exp  10 分鐘
// 標頭 typ＝APP_TICKET_TYP、alg＝ES256、kid＝金鑰代號（換鑰時新舊公鑰並存，見 docs/architecture.md）。
//
// 這個檔案沒有 import：jose 由呼叫端注入（Deno 用 esm.sh 版、Node 測試用 npm 版），兩邊共用同一份規則。
//
// Edge Function secrets：
//   NLC_APP_TICKET_JWKS     公鑰（JWKS JSON，或單把 JWK）。沒設＝不收票（回 503，Logto token 照舊可用）。
//   NLC_APP_TICKET_AUDIENCE 選填；要和 Vercel 的 AUTH_TICKET_AUDIENCE 相同。

export const APP_TICKET_ISSUER = "nlc-bible-auth";
export const APP_TICKET_TYP = "nlc-ticket+jwt";
export const APP_TICKET_ALG = "ES256";
export const APP_TICKET_DEFAULT_AUDIENCE = "nlc-bible-edge";
export const APP_TICKET_TTL_SEC = 600;
// 簽發端寫錯 TTL 或私鑰外洩後有人簽長效票：效期超過這個就不收
export const APP_TICKET_MAX_LIFETIME_SEC = 900;
export const APP_TICKET_CLOCK_TOLERANCE_SEC = 30;
export const APP_TICKET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeSegment(segment) {
  const normalized = String(segment).replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(normalized + "===".slice((normalized.length + 3) % 4)));
}

/** 只看（未驗證的）標頭決定走哪條路；是不是真的票由 verify() 決定，驗不過一律拒絕，不退回 Logto 路徑。 */
export function isAppTicket(token) {
  if (typeof token !== "string" || token.split(".").length !== 3) return false;
  try {
    return decodeSegment(token.split(".")[0])?.typ === APP_TICKET_TYP;
  } catch (_) {
    return false;
  }
}

/** NLC_APP_TICKET_JWKS：{ keys: [...] } 或單把 JWK。混進私鑰（有 d）當成設定錯誤：私鑰只能在 Vercel。 */
export function parseAppTicketJwks(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, reason: "not_configured" };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    return { ok: false, reason: "misconfigured" };
  }
  const keys = Array.isArray(parsed?.keys) ? parsed.keys : (parsed && typeof parsed === "object" && parsed.kty ? [parsed] : []);
  const usable = keys.length > 0 && keys.every((key) =>
    key && key.kty === "EC" && key.crv === "P-256" && typeof key.kid === "string" && key.kid && !("d" in key)
  );
  return usable ? { ok: true, jwks: { keys } } : { ok: false, reason: "misconfigured" };
}

/** Edge Function 回應用：設定問題 503（不是會友的錯，前端別登出），其他一律 401。 */
export function appTicketHttpError(reason) {
  return reason === "not_configured" || reason === "misconfigured"
    ? { status: 503, error: "app_ticket_not_configured" }
    : { status: 401, error: "invalid_app_ticket" };
}

function reasonFromJoseError(err) {
  const code = String(err?.code || "");
  if (code === "ERR_JWT_EXPIRED") return "expired";
  if (code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") return "bad_signature";
  if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED") return `claim_${String(err?.claim || "unknown")}`;
  if (code === "ERR_JWKS_NO_MATCHING_KEY" || code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS") return "unknown_key";
  if (code === "ERR_JOSE_ALG_NOT_ALLOWED" || code === "ERR_JOSE_NOT_SUPPORTED") return "unsupported_alg";
  return "malformed";
}

/**
 * createAppTicketVerifier({ jose, getEnv })
 *   verify(token) → { ok: true, profileId, sessionId } | { ok: false, reason }
 * 一律驗：不看 NLC_JWT_VERIFY_MODE（那是 Logto token 漸進上線用的，票從第一天就強制）。
 */
export function createAppTicketVerifier({ jose, getEnv }) {
  let cachedRaw = null;
  let cachedKeys = null;
  const stats = { since: Date.now(), counts: {}, detailed: 0 };

  function keySet() {
    const raw = String(getEnv("NLC_APP_TICKET_JWKS") || "");
    if (raw !== cachedRaw) {
      const parsed = parseAppTicketJwks(raw);
      cachedKeys = parsed.ok ? { ok: true, keys: jose.createLocalJWKSet(parsed.jwks) } : parsed;
      cachedRaw = raw;
      if (parsed.reason === "misconfigured") console.error(JSON.stringify({ event: "app_ticket_jwks_misconfigured" }));
    }
    return cachedKeys;
  }

  async function verify(token) {
    const keys = keySet();
    if (!keys.ok) return { ok: false, reason: keys.reason };
    const audience = String(getEnv("NLC_APP_TICKET_AUDIENCE") || "").trim() || APP_TICKET_DEFAULT_AUDIENCE;
    let payload;
    try {
      ({ payload } = await jose.jwtVerify(token, keys.keys, {
        issuer: APP_TICKET_ISSUER,
        audience,
        algorithms: [APP_TICKET_ALG],
        typ: APP_TICKET_TYP,
        clockTolerance: APP_TICKET_CLOCK_TOLERANCE_SEC,
        // iat 不可在未來、也不可早於 15 分鐘前：只看 exp - iat 的話，iat／exp 一起往後推一年的票會有效一年
        maxTokenAge: APP_TICKET_MAX_LIFETIME_SEC,
        requiredClaims: ["sub", "sid", "iat", "exp"]
      }));
    } catch (err) {
      return { ok: false, reason: reasonFromJoseError(err) };
    }
    if (!APP_TICKET_UUID_RE.test(String(payload.sub))) return { ok: false, reason: "claim_sub" };
    if (!APP_TICKET_UUID_RE.test(String(payload.sid))) return { ok: false, reason: "claim_sid" };
    if (typeof payload.iat !== "number" || payload.exp - payload.iat > APP_TICKET_MAX_LIFETIME_SEC) {
      return { ok: false, reason: "claim_lifetime" };
    }
    return { ok: true, profileId: String(payload.sub).toLowerCase(), sessionId: String(payload.sid).toLowerCase() };
  }

  /** 觀察用：每 5 分鐘一行彙總，失敗明細每個時間窗最多 20 筆（只印來源和原因，不印票或身分）。 */
  function record(source, result) {
    const key = `${source}:${result.ok ? "ok" : result.reason}`;
    stats.counts[key] = (stats.counts[key] || 0) + 1;
    if (!result.ok && stats.detailed < 20) {
      stats.detailed++;
      console.warn(JSON.stringify({ event: "app_ticket_rejected", source, reason: result.reason }));
    }
    if (Date.now() - stats.since >= 5 * 60 * 1000) {
      console.log(JSON.stringify({ event: "app_ticket_summary", windowSec: Math.round((Date.now() - stats.since) / 1000), counts: stats.counts }));
      stats.since = Date.now();
      stats.counts = {};
      stats.detailed = 0;
    }
  }

  return { verify, record };
}

/**
 * 票驗過之後查 session 還在不在：沒撤銷、沒閒置過期、沒超過最長期限、屬於票上那個人。
 * 帳號停用時觸發器會撤銷它所有的 session（20261202075218_app_sessions.sql），所以這裡也擋停用帳號。
 * 回傳那一列（columns 由呼叫端決定）或 null；查詢失敗丟錯，不可當成有效。
 */
export async function loadAppTicketSession(supabaseAdmin, ticket, columns = "id", now = Date.now()) {
  const nowIso = new Date(now).toISOString();
  const { data, error } = await supabaseAdmin
    .from("app_sessions")
    .select(columns)
    .eq("id", ticket.sessionId)
    .eq("profile_id", ticket.profileId)
    .is("revoked_at", null)
    .gt("idle_expires_at", nowIso)
    .gt("absolute_expires_at", nowIso)
    .maybeSingle();
  if (error) throw new Error("app_session_lookup_failed");
  return data || null;
}
