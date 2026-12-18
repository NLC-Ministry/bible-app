// #736 身分審核：沿用 nlc-session（驗 token、user_identities 解析／建立 profile、會員中心、角色），
// 伺服器對伺服器呼叫，不另外複製一份邏輯。
import { getUserOnboardingBlock } from "../../js/member-journey.mjs";

const NLC_SESSION_TIMEOUT_MS = 12000;
export const MEMBER_RECHECK_MS = 24 * 60 * 60 * 1000;

/**
 * 回傳：
 *   { ok: true, payload }
 *   { ok: false, rejected, status, error }   nlc-session 回應失敗，status 區分 token 拒絕與帳號解析失敗
 *   { ok: false, rejected: false, error }   沒收到回應（逾時、連不上）
 */
export async function callNlcSession(config, { accessToken, idToken }, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NLC_SESSION_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${config.supabaseUrl}/functions/v1/nlc-session`, {
      method: "POST",
      headers: {
        apikey: config.supabaseAnonKey,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ access_token: accessToken, id_token: idToken || null }),
      signal: controller.signal
    });
    const payload = await response.json().catch(() => ({}));
    if (response.ok && payload?.edge_session && payload?.profile?.id) return { ok: true, payload };
    const rejected = [400, 401, 403, 409].includes(response.status);
    return { ok: false, rejected, status: response.status, error: String(payload?.error || `http_${response.status}`) };
  } catch (err) {
    return { ok: false, rejected: false, error: err?.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

/** 存進 app_sessions.member_snapshot 的部分：判斷狀態和前端顯示需要的，不存除錯欄位。 */
export function pickMemberSnapshot(payload) {
  if (!payload?.profile?.id) return null;
  return {
    profile: payload.profile,
    locked_fields: Array.isArray(payload.locked_fields) ? payload.locked_fields : [],
    membership_status: payload.membership_status ?? null
  };
}

/**
 * 開 App 時的狀態。會員中心暫時讀不到（member_context_unavailable）不擋：
 * 伺服器之後會再重查，前端照常進 App（#736 設計：這類暫時性問題不再變成一張卡）。
 */
export function decideSessionState(snapshot) {
  const block = getUserOnboardingBlock(snapshot?.profile || null);
  if (!block) return { state: "signed_in", block: null };
  if (block.reason === "member_not_registered") return { state: "needs_registration", block };
  if (block.reason === "inactive_membership") return { state: "inactive", block };
  return { state: "signed_in", block };
}

export function memberSnapshotIsStale(checkedAt, now = Date.now()) {
  const at = Date.parse(checkedAt || "");
  return !Number.isFinite(at) || now - at >= MEMBER_RECHECK_MS;
}
