// #736 cookie：名稱加 __Host- 前綴（必須 Secure、Path=/、不可設 Domain），JS 讀不到（HttpOnly）。
// RFC 10017 §6.1.3.2。

// 登入狀態：SameSite=Strict。從 LINE 等外部連結點進來時，第一個頁面請求不會帶它，
// 但頁面載入後的同網域 fetch（/api/auth/session）會帶，所以不影響。
export const SESSION_COOKIE = "__Host-nlc_session";
// 登入流程（state／PKCE／nonce）：從 Logto 回來是跨站的頂層導向（staging 在 vercel.app），要 Lax 才會帶回來。
export const FLOW_COOKIE = "__Host-nlc_auth_flow";
export const FLOW_MAX_AGE_SEC = 15 * 60;

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name || name in out) continue;
    out[name] = part.slice(index + 1).trim();
  }
  return out;
}

export function serializeCookie(name, value, { maxAge, sameSite = "Strict" } = {}) {
  const parts = [`${name}=${value}`, "Path=/", "Secure", "HttpOnly", `SameSite=${sameSite}`];
  if (Number.isFinite(maxAge)) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  return parts.join("; ");
}

export function clearCookie(name, sameSite = "Strict") {
  return serializeCookie(name, "", { maxAge: 0, sameSite });
}

export function encodeFlow(flow) {
  return Buffer.from(JSON.stringify(flow), "utf8").toString("base64url");
}

export function decodeFlow(raw) {
  if (!raw) return null;
  try {
    const flow = JSON.parse(Buffer.from(String(raw), "base64url").toString("utf8"));
    if (!flow || typeof flow !== "object") return null;
    if (![flow.state, flow.verifier, flow.nonce].every((v) => typeof v === "string" && v.length >= 20)) return null;
    return flow;
  } catch (_) {
    return null;
  }
}
