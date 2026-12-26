// #677：登入成功後在裝置記下這次的方式，換了登入方式開出空帳號時，「找回計畫」（js/plan-recovery.mjs）
// 靠它知道原本是哪個帳號。只存遮罩值，一般登出不清。
// 登入卡不顯示這份紀錄（#787，維護者 2026-12-25）：登入前不提醒，登入後發現是新的空帳號再處理。
//
// 建立未滿 30 天又沒有計畫的帳號不記：分裂後開的空帳號如果記下來，提醒就會指向它，
// 不是原本有計畫的舊帳號。建立時間不明又沒有計畫時也不記。
import {
  ACCOUNT_SWITCH_HINT_MAX_AGE_DAYS,
  currentLoginMethod
} from "./modules/account-switch-hint.mjs";
import { OFFLINE_IDENTITY_KEY, parseOfflineIdentity } from "./data/offline-identity.mjs";

export const LAST_LOGIN_METHOD_KEY = "nlc_last_login_method";
const DAY_MS = 24 * 60 * 60 * 1000;

function defaultStorage() {
  return typeof localStorage !== "undefined" ? localStorage : null;
}

function shouldRemember({ accountCreatedAt, hasAnyPlan, now }) {
  if (hasAnyPlan) return true;
  const createdAt = Date.parse(String(accountCreatedAt || ""));
  return Number.isFinite(createdAt) && now - createdAt > ACCOUNT_SWITCH_HINT_MAX_AGE_DAYS * DAY_MS;
}

/** 記下這次的登入方式，回傳記下的內容；這個帳號不該記或存不了就回 null。 */
export function rememberLoginMethod({
  user,
  accountCreatedAt,
  hasAnyPlan,
  profileId,
  storage = defaultStorage(),
  now = Date.now()
} = {}) {
  if (!storage || !shouldRemember({ accountCreatedAt, hasAnyPlan, now })) return null;
  const record = currentLoginMethod(user);
  // 帳號 ID 只用來判斷「現在這個帳號是不是裝置記得的那個」（#664），不是憑證，伺服器完全不看。
  if (profileId) record.profileId = String(profileId);
  try {
    storage.setItem(LAST_LOGIN_METHOD_KEY, JSON.stringify(record));
  } catch (_) {
    return null;
  }
  return record;
}

function parseRecord(raw) {
  try {
    const parsed = JSON.parse(raw);
    let record = null;
    if (parsed && (parsed.method === "phone" || parsed.method === "email") && parsed.masked) {
      record = { method: parsed.method, masked: String(parsed.masked) };
      if (parsed.profileId) record.profileId = String(parsed.profileId);
    } else if (parsed && parsed.method === "") {
      record = { method: "", masked: "" };
    }
    return record;
  } catch (_) {
    return null;
  }
}

function hasStoredPlans(storage) {
  try {
    const plans = JSON.parse(storage.getItem("active_reading_plans") || "[]");
    return Array.isArray(plans) && plans.length > 0;
  } catch (_) {
    return false;
  }
}

// 第一次升級的裝置還沒有紀錄：從身分快照帶入。這裡只取遮罩後的方式，不拿快照當身分，
// 所以過期的快照也可以讀。
function seedFromIdentitySnapshot(storage, now) {
  const profile = parseOfflineIdentity(storage.getItem(OFFLINE_IDENTITY_KEY))?.profile;
  if (!profile?.id) return null;
  return rememberLoginMethod({
    user: profile,
    accountCreatedAt: profile.created_at,
    hasAnyPlan: hasStoredPlans(storage),
    profileId: profile.id,
    storage,
    now
  });
}

/** 讀裝置上的紀錄（沒有就試著從快照帶入）；都沒有回 null。 */
export function readLastLoginMethod({ storage = defaultStorage(), now = Date.now() } = {}) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LAST_LOGIN_METHOD_KEY);
    return raw ? parseRecord(raw) : seedFromIdentitySnapshot(storage, now);
  } catch (_) {
    return null;
  }
}
