// 後台唯讀名單的「測驗結果唯讀」模式（#743）。
//
// 後台外殼（admin/src/views/LegacyHost.tsx）在 iframe 開機時帶 readOnly：這個人只有 quiz.results.read
// （#742 的唯讀名單），沒有 content.manage。照搬的舊管理畫面（admin.js、exam.js）依這個旗標：
//   · 區塊只剩雲柱測驗、大測驗；小測驗與其他區塊都不顯示
//   · 雲柱只留「統計」「得獎與兌換」，大測驗只留每張試卷的統計（作答與成績）
//   · 不畫任何會改資料的按鈕，也不畫匯出
// 只是畫面；真正的擋在伺服器（寫入的 SQL 函式只認系統管理員、匯出要 admin-api 的 content.manage）。
let readOnly = false;

export function setResultsReadOnly(value) {
  readOnly = value === true;
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-results-readonly", readOnly);
  }
}

export function isResultsReadOnly() {
  return readOnly;
}
