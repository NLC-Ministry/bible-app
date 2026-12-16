// 鈴鐺「全部已讀」（#768）：把每一種通知都標成已讀，各自成敗、互不影響。
// 回報的新回覆刻意不在這裡：要打開對話才算已讀。

const SOURCES = [
  { label: "關心提醒", run: db => db.acknowledgeAllCareReminders() },
  { label: "小測驗", run: db => db.acknowledgeQuizNotification(null) },
  { label: "大測驗", run: db => db.acknowledgeExamNotification(null) },
  { label: "經文注釋審核", run: db => db.acknowledgeCommentaryReviewNotification(null) }
];

// 小測驗、大測驗在後台關閉時，伺服器不給讀也不給標：沒有未讀可標，不算失敗
const isFeatureDisabled = error =>
  /_feature_disabled$/.test(String((error && (error.error || error.message)) || error || ""));

/**
 * @param {object} db  js/db.js 的 db
 * @returns {Promise<string[]>} 標記失敗的通知種類（全部成功就是空陣列）
 */
export async function markAllNotificationsRead(db) {
  const results = await Promise.all(SOURCES.map(async ({ label, run }) => {
    try {
      const { error } = await run(db);
      if (!error || isFeatureDisabled(error)) return null;
      console.warn(`[Notifications] mark all read failed: ${label}`, error);
    } catch (error) {
      console.warn(`[Notifications] mark all read failed: ${label}`, error);
    }
    return label;
  }));
  db.forgetInflightReads();
  return results.filter(Boolean);
}
