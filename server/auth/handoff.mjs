// #787 iPhone 主畫面 App 用 LINE 登入：在 Safari 登入，核准後交給主畫面 App。這裡只有密鑰與挑戰值（純函式）。
//
// 主畫面 App 持有密鑰（HttpOnly cookie）；登入網址只帶挑戰值＝密鑰的雜湊＋期限＋伺服器簽章。
// 挑戰值公開也領不走登入：領取要密鑰。資料表與狀態見 supabase/migrations/*_app_login_handoffs.sql。
import { createHmac, timingSafeEqual } from "node:crypto";
import { base64url, randomToken, sha256Hex } from "./crypto.mjs";

// 密鑰：只在主畫面 App。確認：只在完成登入的瀏覽器。都是 SameSite=Strict，頁面載入後用同網域 fetch 帶。
export const HANDOFF_COOKIE = "__Host-nlc_handoff";
export const HANDOFF_APPROVE_COOKIE = "__Host-nlc_handoff_approve";

const MINUTE = 60;
export const CHALLENGE_TTL_SEC = 60 * MINUTE;
// 挑戰快到期前登入成功的人，還要 15 分鐘確認＋5 分鐘領取＋10 分鐘重領。
export const CLAIM_GRACE_SEC = 30 * MINUTE;
// 剩不到這麼久就換新的，免得按下去沒多久就過期。
const REUSE_MIN_REMAINING_SEC = 30 * MINUTE;
export const APPROVE_COOKIE_MAX_AGE_SEC = 20 * MINUTE;

const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const CHALLENGE_RE = /^([0-9a-f]{64})\.(\d{10})\.([A-Za-z0-9_-]{43})$/;

function mac(encKey, label, value) {
  const key = createHmac("sha256", encKey).update("nlc-login-handoff-v1").digest();
  return base64url(createHmac("sha256", key).update(`${label}:${value}`).digest());
}

function sign(encKey, hash, exp) {
  return mac(encKey, "challenge", `${hash}.${exp}`);
}

function sameText(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 兩位數字（10～99），主畫面 App 和確認畫面各自由同一個挑戰推得。只給人核對，不是驗證碼。 */
export function handoffCode(challengeHash) {
  return String(10 + (parseInt(String(challengeHash).slice(0, 8), 16) % 90));
}

/** 驗簽與期限；graceSec 給領取用。不合法或過期回 null。 */
export function verifyChallenge(raw, encKey, nowMs, graceSec = 0) {
  const match = CHALLENGE_RE.exec(String(raw || ""));
  if (!match) return null;
  const [, hash, expText, signature] = match;
  if (!sameText(signature, sign(encKey, hash, expText))) return null;
  const exp = Number(expText);
  return nowMs < (exp + graceSec) * 1000 ? { hash, exp } : null;
}

function toHandoff(secret, exp, encKey) {
  const hash = sha256Hex(secret);
  return { secret, hash, exp, challenge: `${hash}.${exp}.${sign(encKey, hash, exp)}`, code: handoffCode(hash) };
}

/** cookie 值＝密鑰.期限.簽章。 */
export function readHandoffCookie(raw, encKey, nowMs, graceSec = CLAIM_GRACE_SEC) {
  const [secret, exp, signature, extra] = String(raw || "").split(".");
  if (extra !== undefined || !SECRET_RE.test(secret || "")) return null;
  if (!verifyChallenge(`${sha256Hex(secret)}.${exp}.${signature}`, encKey, nowMs, graceSec)) return null;
  return toHandoff(secret, Number(exp), encKey);
}

/** 登入卡每次顯示都會要：還夠久就沿用同一組，不然換新的。 */
export function issueHandoff(rawCookie, encKey, nowMs) {
  const current = readHandoffCookie(rawCookie, encKey, nowMs, -REUSE_MIN_REMAINING_SEC);
  if (current) return current;
  return toHandoff(randomToken(32), Math.floor(nowMs / 1000) + CHALLENGE_TTL_SEC, encKey);
}

export function handoffCookieValue({ secret, challenge }) {
  const [, exp, signature] = challenge.split(".");
  return `${secret}.${exp}.${signature}`;
}

/** 由密鑰推得，不是隨機：領取的回應沒送到時，重領會拿到同一個 session。沒有伺服器金鑰推不出來。 */
export function handoffSessionToken(secret, encKey) {
  return mac(encKey, "session", secret);
}
