// 回報的狀態與結案原因（#683）。後台和 App 泡泡的回覆模式共用；後端的合法值在 _issue_close_report 和 admin-api policy。

/** 可以直接切換的狀態；已結案只能走結案流程。 */
export const REPORT_OPEN_STATUSES = ["pending", "waiting_member", "processing"] as const;

export const REPORT_STATUS_LABEL: Record<string, string> = {
  pending: "待回覆",
  waiting_member: "等會友",
  processing: "等開發",
  resolved: "已結案・已解決",
  ignored: "已結案・已存檔"
};

/** 可以手動選的結案原因。no_response 只有自動結案會用。 */
export const REPORT_CLOSE_REASONS = ["fixed", "answered", "cannot_reproduce", "suggestion_noted", "other"] as const;
export type ReportCloseReason = typeof REPORT_CLOSE_REASONS[number];

export const REPORT_CLOSE_REASON_LABEL: Record<string, string> = {
  fixed: "已修復",
  answered: "已解答",
  cannot_reproduce: "無法重現",
  suggestion_noted: "建議已記錄",
  other: "其他",
  no_response: "會友未回覆"
};

// 伺服器會清掉控制字元，所以預設文字不放換行。
// 「不用回覆」：會友道謝會把回報重開（#734），先講清楚解決了就不必回。
const CLOSE_MESSAGE: Record<ReportCloseReason, string> = {
  fixed: "這個問題已經修好了，請重新開啟 App 確認。問題解決的話不用回覆；如果還有狀況，直接在這裡回覆就好。",
  answered: "你的問題已經回覆了，先把這則回報結案。問題解決的話不用回覆；還有疑問直接在這裡回覆就好。",
  cannot_reproduce: "我們查過後重現不出這個狀況，先把這則回報結案。如果再發生，直接在這裡回覆，並附上截圖會更好查。",
  suggestion_noted: "謝謝你的建議，我們已經記錄下來了，先把這則回報結案。不用另外回覆；之後如有補充，直接在這裡回覆就好。",
  other: "這則回報先結案。問題解決的話不用回覆；如果問題還在，直接在這裡回覆就好。"
};

/** 結案表單的說明：會友回覆重開過的回報可以不留言（#733）。 */
export function closeFormHint(messageOptional: boolean): string {
  return messageOptional
    ? "會友已經收過結案訊息，這次可以不留言；有填才會傳給會友。會友之後回覆，回報會自動重新打開。"
    : "這段訊息會傳給會友。會友之後回覆，回報會自動重新打開。";
}

/** 會友按「解決了」（#734）在對話裡顯示的文字。 */
export const MEMBER_THANKS_TEXT = "會友按了「解決了，謝謝」";

/**
 * 會友按「解決了」的時間要插在第幾則訊息之前（#734）；沒按過回 -1。
 * 傳進來的是依時間排好的各則訊息時間。
 */
export function thanksInsertIndex(messageTimes: readonly string[], thankedAt: string | null | undefined): number {
  if (!thankedAt) return -1;
  const at = Date.parse(thankedAt);
  if (Number.isNaN(at)) return -1;
  const index = messageTimes.findIndex((time) => Date.parse(time) > at);
  return index === -1 ? messageTimes.length : index;
}

/** 這次結案會友已經按過「解決了」：按的時間不早於結案時間。 */
export function thankedThisClosure(closedAt: string | null | undefined, thankedAt: string | null | undefined): boolean {
  if (!closedAt || !thankedAt) return false;
  return Date.parse(thankedAt) >= Date.parse(closedAt);
}

export function isClosedStatus(status: string): boolean {
  return status === "resolved" || status === "ignored";
}

/** 狀態的顯示文字；已結案且知道原因時寫原因（較早結案的回報沒有原因）。 */
export function reportStatusText(status: string, closeReason?: string | null): string {
  if (isClosedStatus(status) && closeReason && REPORT_CLOSE_REASON_LABEL[closeReason]) {
    return `已結案・${REPORT_CLOSE_REASON_LABEL[closeReason]}`;
  }
  return REPORT_STATUS_LABEL[status] || status;
}

function defaultMessage(reason: string): string {
  return CLOSE_MESSAGE[reason as ReportCloseReason] || "";
}

/** 換原因時帶入新的預設文字；已經手改過的內容不覆蓋。 */
export function closeMessageForReason(currentBody: string, previousReason: string, nextReason: string): string {
  const untouched = !currentBody.trim() || currentBody === defaultMessage(previousReason);
  return untouched ? defaultMessage(nextReason) : currentBody;
}
