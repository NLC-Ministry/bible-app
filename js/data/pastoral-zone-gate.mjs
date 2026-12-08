// 2026-10-01 起的教會階段計畫要求牧區（assert_campaign_stage_open 丟
// plan_requires_pastoral_zone）。牧區由會員中心管，速讀 App 的 profiles 只是
// 會友「最後一次同步」時的副本：會員中心核准後不會主動通知 App（#754）。
// 所以被擋時先同步一次再試；仍被擋，就依會員中心給的下一步說明，
// 別叫正在等審核的人「去完成牧區設定」。

export const PASTORAL_ZONE_REQUIRED_CODE = "plan_requires_pastoral_zone";

export const PASTORAL_ZONE_DEFAULT_MESSAGE = "這個階段開放前，請先到會員中心完成牧區設定，才能加入。";

export const PASTORAL_ZONE_AWAITING_REVIEW_MESSAGE =
  "你的會籍申請正在由教會審核。審核通過後，到「個人」頁按會員資料旁的同步按鈕（或重新開啟 App），就能加入。";

const AWAITING_REVIEW_ACTIONS = new Set(["await_membership_review", "await_placement_review"]);

export function isAwaitingMemberHubReview(user) {
  return AWAITING_REVIEW_ACTIONS.has(String(user?.member_context_required_action || ""));
}

export function hasPastoralZone(user) {
  return String(user?.pastoral_zone || "").trim() !== "";
}

export function isPastoralZoneRequiredError(error) {
  if (!error) return false;
  const raw = typeof error === "string"
    ? error
    : [error.message, error.error, error.details].filter(Boolean).join(" ");
  return raw.includes(PASTORAL_ZONE_REQUIRED_CODE);
}

export function pastoralZoneRequiredMessage(user) {
  return isAwaitingMemberHubReview(user) ? PASTORAL_ZONE_AWAITING_REVIEW_MESSAGE : PASTORAL_ZONE_DEFAULT_MESSAGE;
}

// run() 回傳帶 .error 的結果（RPC 包裝或 supabase 查詢結果都行）。
// 只有「被牧區擋」才同步，而且只有同步後真的拿到牧區才重試一次：
// 被擋代表伺服器端整筆交易已回滾，重試不會重複寫入。
export async function retryAfterMemberHubSync(run, { sync, getUser }) {
  const first = await run();
  if (!isPastoralZoneRequiredError(first?.error)) return first;
  try {
    await sync();
  } catch {
    return first;
  }
  if (!hasPastoralZone(getUser())) return first;
  return run();
}
