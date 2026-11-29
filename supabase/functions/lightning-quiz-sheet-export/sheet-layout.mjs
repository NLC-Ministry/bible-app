// #729：把 lightning_quiz_week_sheet_export 的回傳排成試算表的工作表（每張是二維陣列）：
// 一天一張（同一天多題由上往下排）＋週彙總一張，新的放最前面（維護者 2026-11-29 定案）。
// 每張右上角（E～J 欄）照維護者原本的表放「參與計畫人數／參與率／答對率」：只算有報名
// 全教會計畫的人（數字由 lightning_quiz_week_sheet_export 算好）；同一天多題時，參與率與答對率
// 改放在各題標題列的 G～J 欄。
// 純函式、不碰網路，vitest 直接測。
//
// 名次規則和後台一樣（js/modules/lightning-quiz-analytics.mjs）：
//   * 單題：只有答對的有名次，依用時快到慢，同秒並列（1、1、3）＝ rankAttempts
//   * 週彙總：答對題數多的在前、同分比答對總用時，都一樣就並列；沒答對的沒有名次＝ buildWeekLeaderboard
// Edge Function 不能 import 前端模組，所以規則在這裡另寫一份；
// scripts/lightning-quiz-sheet-export.test.mjs 拿同一份資料比對兩邊的名次，改一邊另一邊會被抓到。

const UNASSIGNED_ZONE_LABEL = "未分配牧區";
const UNASSIGNED_REGION_LABEL = "未分配大區";
const STATUS_LABELS = { correct: "答對", wrong: "答錯", in_progress: "未完成" };
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

export const ATTEMPT_HEADERS = ["名次", "姓名", "大區", "牧區", "小組", "結果", "作答時間（秒）", "送出時間"];

// 會友把名字設成 =HYPERLINK(...) 之類時，寫進試算表不能變成公式（同 csv-cell.mjs 的規則）。
const FORMULA_PREFIX_RE = /^[=+\-@\t\r\n]/;
export function sheetText(value) {
  const text = value == null ? "" : String(value);
  return FORMULA_PREFIX_RE.test(text) ? `'${text}` : text;
}

function seconds(ms) {
  const value = Number(ms);
  if (ms == null || !Number.isFinite(value)) return "";
  return Math.round(Math.max(0, value) / 100) / 10;
}

function taiwanParts(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(date).map(part => [part.type, part.value]));
  return parts;
}

export function formatTaiwanDateTime(value) {
  const p = value ? taiwanParts(value) : null;
  return p ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` : "";
}

/** 2026-11-24 → 「11/24（二）」 */
export function formatQuizDay(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  if (!match) return String(dateStr || "");
  const weekday = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
  return `${Number(match[2])}/${Number(match[3])}（${WEEKDAYS[weekday]}）`;
}

/** 每天一張：2026-11-23（一）；同一天重跑寫回同一張 */
export function daySheetName(dateStr) {
  const label = formatQuizDay(dateStr);
  const weekday = /（.）$/.exec(label)?.[0] ?? "";
  return `${dateStr}${weekday}`;
}

/** 週彙總：週彙總 2026-11-23～11-29 */
export function summarySheetName(weekStart, weekEnd) {
  return `週彙總 ${weekStart}～${String(weekEnd || "").slice(5)}`;
}

export function rankAttempts(attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  const ranks = new Map();
  const correct = list
    .filter(attempt => attempt.status === "correct")
    .sort((a, b) => (Number(a.elapsedMs) || 0) - (Number(b.elapsedMs) || 0));
  correct.forEach((attempt, index) => {
    const prev = correct[index - 1];
    const tied = prev && (Number(prev.elapsedMs) || 0) === (Number(attempt.elapsedMs) || 0);
    ranks.set(attempt, tied ? ranks.get(prev) : index + 1);
  });
  return list.map(attempt => ({ ...attempt, rank: ranks.get(attempt) ?? null }));
}

function compareWeekMembers(a, b) {
  return (Number(b.correct) || 0) - (Number(a.correct) || 0)
    || (Number(a.correctElapsedMs) || 0) - (Number(b.correctElapsedMs) || 0)
    || String(a.name || "").localeCompare(String(b.name || ""), "zh-Hant");
}

export function rankWeekMembers(members) {
  const sorted = [...(Array.isArray(members) ? members : [])].sort(compareWeekMembers);
  let rank = null;
  return sorted.map((member, index) => {
    if ((Number(member.correct) || 0) <= 0) return { ...member, rank: null };
    const prev = sorted[index - 1];
    const tied = prev && rank !== null && Number(prev.correct) === Number(member.correct)
      && Number(prev.correctElapsedMs) === Number(member.correctElapsedMs);
    if (!tied) rank = index + 1;
    return { ...member, rank };
  });
}

function questionTitle(question) {
  const parts = [formatQuizDay(question.riseDate)];
  if (question.riseTimeStart || question.riseTimeEnd) parts.push(`${question.riseTimeStart || ""}–${question.riseTimeEnd || ""}`);
  if ((Number(question.questionCount) || 0) > 1) parts.push(`第 ${question.questionNumber}／${question.questionCount} 題`);
  const attempts = Array.isArray(question.attempts) ? question.attempts : [];
  const submitted = attempts.filter(a => a.status !== "in_progress").length;
  const correct = attempts.filter(a => a.status === "correct").length;
  let title = `${parts.join(" ")}　作答 ${submitted} 人、答對 ${correct} 人`;
  if (question.ended === false) title += "（時段還沒結束，名單不是最後結果）";
  return title;
}

function orgCells(person) {
  return [
    sheetText(person.name || "（未命名）"),
    sheetText(person.greatRegion || UNASSIGNED_REGION_LABEL),
    sheetText(person.pastoralZone || UNASSIGNED_ZONE_LABEL),
    sheetText(person.smallGroup || "")
  ];
}

// 「35 / 617 = 6%」；分母是 0 就只寫「—」
export function formatRatio(numerator, denominator) {
  const num = Number(numerator) || 0;
  const den = Number(denominator) || 0;
  if (den <= 0) return "—";
  return `${num} / ${den} = ${Math.round((num / den) * 100)}%`;
}

const STATS_COLUMN = 4; // E 欄

// 把 cells 放在某一列的 E 欄（或 offset 之後）起；前面不足的補空字串
function placeAt(row, cells, column = STATS_COLUMN) {
  const out = [...row];
  while (out.length < column) out.push("");
  out.splice(column, cells.length, ...cells);
  return out;
}

const planCountCells = count => ["參與計畫人數", Number(count) || 0];
const questionRateCells = question => [
  "參與率", formatRatio(question.planSubmitted, question.planCount),
  "答對率", formatRatio(question.planCorrect, question.planSubmitted)
];

function sheetBuilder(sheetName) {
  const rows = [];
  const boldRows = [];
  const push = (row, bold = false) => {
    if (bold) boldRows.push(rows.length);
    rows.push(row);
  };
  return { push, sheet: { sheetName, rows, boldRows } };
}

const EXPORT_NOTE = "（名次是系統依秒數排的原始名次，沒有扣掉人工排除的人）";

function buildDaySheet(riseDate, questions, exportedAt) {
  const { push, sheet } = sheetBuilder(daySheetName(riseDate));
  const single = questions.length === 1;
  push(placeAt([`雲柱測驗 ${sheet.sheetName}`], [
    ...planCountCells(questions[0]?.planCount),
    ...(single ? questionRateCells(questions[0]) : [])
  ]), true);
  push([`匯出時間：${formatTaiwanDateTime(exportedAt)}${EXPORT_NOTE}`]);
  push(placeAt([], ["（統計只算有報名全教會計畫、有送出的人；名單列出所有作答的人）"]));
  questions.forEach((question, index) => {
    if (index > 0) push([]);
    push(single ? [questionTitle(question)] : placeAt([questionTitle(question)], questionRateCells(question), STATS_COLUMN + 2), true);
    push(ATTEMPT_HEADERS, true);
    const attempts = rankAttempts(question.attempts);
    if (attempts.length === 0) push(["（沒有人作答）"]);
    attempts.forEach(attempt => push([
      attempt.rank ?? "",
      ...orgCells(attempt),
      STATUS_LABELS[attempt.status] || "",
      attempt.status === "in_progress" ? "" : seconds(attempt.elapsedMs),
      formatTaiwanDateTime(attempt.completedAt)
    ]));
  });
  return sheet;
}

function buildSummarySheet(weekStart, weekEnd, questionCount, members, plan, exportedAt) {
  const { push, sheet } = sheetBuilder(summarySheetName(weekStart, weekEnd));
  push(placeAt([`雲柱測驗週彙總 ${weekStart}～${weekEnd}（共 ${questionCount} 題）`], [
    ...planCountCells(plan?.count),
    "參與率", formatRatio(plan?.participants, plan?.count),
    "答對率", formatRatio(plan?.correct, plan?.answered)
  ]), true);
  push([`匯出時間：${formatTaiwanDateTime(exportedAt)}${EXPORT_NOTE}`]);
  push(placeAt([], ["（只算有報名全教會計畫的人；答對率＝答對題數 ÷ 送出題數）"]));
  if (questionCount === 0) push(["這週沒有已排程的題目"]);
  push(["名次", "姓名", "大區", "牧區", "小組", "送出題數", "答對題數", "答對總用時（秒）"], true);
  const ranked = rankWeekMembers(members);
  if (ranked.length === 0) push(["（這週沒有人送出作答）"]);
  ranked.forEach(member => push([
    member.rank ?? "",
    ...orgCells(member),
    Number(member.answered) || 0,
    Number(member.correct) || 0,
    (Number(member.correct) || 0) > 0 ? seconds(member.correctElapsedMs) : ""
  ]));
  return sheet;
}

/**
 * @returns {{ sheetName: string, rows: (string|number)[][], boldRows: number[] }[]}
 *   依試算表由左到右的順序：週彙總、最後一天、…、第一天（新的在最前面）。
 *   rows 長短不一（Apps Script 會補齊）；boldRows 是要粗體的列（0 起算）。
 */
export function buildWeekSheets(data, exportedAt = new Date()) {
  const weekStart = String(data?.weekStart || "");
  const weekEnd = String(data?.weekEnd || "");
  const questions = Array.isArray(data?.questions) ? data.questions : [];
  const byDay = new Map();
  questions.forEach(question => {
    const day = String(question.riseDate || "");
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(question);
  });
  const days = [...byDay.keys()].sort().reverse();
  return [
    buildSummarySheet(weekStart, weekEnd, questions.length, data?.members, data?.plan, exportedAt),
    ...days.map(day => buildDaySheet(day, byDay.get(day), exportedAt))
  ];
}
