// 自己安排讀經（#801）：現成範本與讀經小幫手的內容和計算，純函式，不用 AI。
//
// 範本和小幫手都先變成一份「草稿」，再加上開始日期算出起訖與每天章數（resolvePlanDraft），
// 最後交給 buildPersonalPlanFields 驗證，跟自己填表單走同一條路。
// 章節怎麼分到每一天由 generatePlanObject 決定；這裡用同一份書卷展開，預覽的章數才對得上。
import { expandPlanBooksToChapters } from "../../supabase/functions/_shared/progress/plan-schedule.mjs";
import { PERSONAL_PLAN_MAX_DAYS, addDays, dayCount, normalizeRestWeekdays, weekdayOf } from "./personal-plans.mjs";

const PENTATEUCH = ["創世記", "出埃及記", "利未記", "民數記", "申命記"];
const GOSPELS = ["馬太福音", "馬可福音", "路加福音", "約翰福音"];

export const WEEKEND = [0, 6];

// 範本：days 是起訖總天數（含休息日）。books 給書卷清單，section 給整個新約／舊約。
// 內容要給牧者看過；改清單時 personal-plan-templates.test.mjs 會核對章數與每天章數。
export const PERSONAL_PLAN_TEMPLATES = [
  { id: "john", title: "約翰福音", books: ["約翰福音"], days: 21 },
  { id: "proverbs", title: "箴言", books: ["箴言"], days: 31 },
  { id: "acts", title: "使徒行傳", books: ["使徒行傳"], days: 28 },
  { id: "romans", title: "羅馬書", books: ["羅馬書"], days: 16 },
  { id: "psalms", title: "詩篇", books: ["詩篇"], days: 30 },
  { id: "gospels", title: "四福音", books: GOSPELS, days: 30 },
  { id: "pentateuch", title: "摩西五經", books: PENTATEUCH, days: 90 },
  { id: "new-testament", title: "新約", section: "new", days: 52 * 7, durationText: "52 週", restWeekdays: WEEKEND, note: "週一到週五" }
];

// 插畫封面（#804）：assets/plan-covers/<id>.svg，圖、底色、書名文字色都在 index.css 的 .plan-cover-art--<id>。
// id 就是範本 id；配不到的用打開的書那張。只看書卷不看名稱：會友可以改名，之前建立的計畫也配得到。
const DEFAULT_COVER = "new-testament";

export function coverForBooks(books, bibleBooks) {
  const wanted = [...new Set(Array.isArray(books) ? books : [])];
  if (wanted.length === 0) return DEFAULT_COVER;
  const within = list => wanted.every(name => list.includes(name));
  const exact = PERSONAL_PLAN_TEMPLATES.find(template => {
    const list = booksOf(template, bibleBooks);
    return list.length === wanted.length && within(list);
  });
  if (exact) return exact.id;
  if (within(GOSPELS)) return "gospels";
  if (within(PENTATEUCH)) return "pentateuch";
  return DEFAULT_COVER;
}

// 小幫手第 1 題：常用範圍；其他的自己挑書卷。
export const HELPER_RANGES = [
  { id: "gospels", title: "四福音", books: GOSPELS },
  { id: "new", title: "新約", section: "new" },
  { id: "pentateuch", title: "摩西五經", books: PENTATEUCH },
  { id: "old", title: "舊約", section: "old" },
  { id: "all", title: "整本聖經", section: "all" }
];

// 小幫手第 2 題：以一章約 5 分鐘估算（各章長短不同，只是讓人好選）。
export const HELPER_TIME_OPTIONS = [
  { chaptersPerDay: 1, label: "約 5 分鐘・1 章" },
  { chaptersPerDay: 3, label: "約 15 分鐘・3 章" },
  { chaptersPerDay: 5, label: "約 25 分鐘・5 章" },
  { chaptersPerDay: 10, label: "約 50 分鐘・10 章" }
];

export function booksOf(range, bibleBooks) {
  if (Array.isArray(range.books)) return [...range.books];
  return (bibleBooks || [])
    .filter(book => range.section === "all" || book.section === range.section)
    .map(book => book.name);
}

export function countChapters(books, bibleBooks) {
  return expandPlanBooksToChapters(books, bibleBooks).length;
}

function countReadingDays(startDate, endDate, restWeekdays) {
  const total = dayCount(startDate, endDate);
  let count = 0;
  for (let offset = 0; offset < total; offset += 1) {
    if (!restWeekdays.includes(weekdayOf(addDays(startDate, offset)))) count += 1;
  }
  return count;
}

// 從 startDate 起第 readingDays 個讀經日；超過個人計畫上限回傳 ""。
function endDateAfterReadingDays(startDate, readingDays, restWeekdays) {
  let left = readingDays;
  for (let offset = 0; offset < PERSONAL_PLAN_MAX_DAYS; offset += 1) {
    const date = addDays(startDate, offset);
    if (restWeekdays.includes(weekdayOf(date))) continue;
    left -= 1;
    if (left === 0) return date;
  }
  return "";
}

export function templateDraft(template, bibleBooks) {
  return {
    name: `${template.title} ${template.durationText || `${template.days} 天`}`,
    books: booksOf(template, bibleBooks),
    restWeekdays: template.restWeekdays || [],
    days: template.days
  };
}

// 自己挑書卷時的名稱：三卷以內全列，再多就寫「○○等 N 卷」。
export function describeBooks(books) {
  if (books.length <= 3) return books.join("、");
  return `${books[0]}等 ${books.length} 卷`;
}

export function helperDraft({ title, books, chaptersPerDay, restWeekdays }) {
  const list = Array.isArray(books) ? books : [];
  if (list.length === 0) return { ok: false, message: "請至少選一卷書。" };
  if (!(Number(chaptersPerDay) > 0)) return { ok: false, message: "請選擇一天有多少時間。" };
  const rest = normalizeRestWeekdays(restWeekdays || []);
  if (rest.length === 7) return { ok: false, message: "一週至少要選一天讀經。" };
  return {
    ok: true,
    draft: { name: `讀完${title || describeBooks(list)}`, books: list, restWeekdays: rest, chaptersPerDay: Number(chaptersPerDay) }
  };
}

// 草稿＋開始日期 → 起訖日、每天約幾章。範本天數固定；小幫手由每天章數往後推算結束日。
export function resolvePlanDraft(draft, startDate, bibleBooks) {
  const totalChapters = countChapters(draft.books, bibleBooks);
  const endDate = draft.days
    ? addDays(startDate, draft.days - 1)
    : endDateAfterReadingDays(startDate, Math.ceil(totalChapters / draft.chaptersPerDay), draft.restWeekdays);
  if (!endDate) return { ok: false, message: "這樣安排會超過 10 年，請增加每天的時間或每週讀經的天數。" };
  const readingDays = countReadingDays(startDate, endDate, draft.restWeekdays);
  return {
    ok: true,
    startDate,
    endDate,
    totalChapters,
    readingDays,
    chaptersPerDay: Math.max(1, Math.round(totalChapters / readingDays))
  };
}

const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

export function describeReadingWeekdays(restWeekdays) {
  if (restWeekdays.length === 0) return "每天";
  if (restWeekdays.length === 2 && WEEKEND.every(day => restWeekdays.includes(day))) return "週一到週五";
  return `每週${[1, 2, 3, 4, 5, 6, 0].filter(day => !restWeekdays.includes(day)).map(day => WEEKDAY_LABELS[day]).join("、")}`;
}
