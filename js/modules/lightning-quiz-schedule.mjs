// js/modules/lightning-quiz-schedule.mjs
// 雲柱測驗後台的排程判斷（純函式，不碰 DOM）。
//
// 資料庫只存兩種狀態（#309）：draft＝準備中、published＝已排程。畫面上的
// 「作答中」「已結束」由日期與時段推算（台灣時間），規則跟 SQL 的
// _lightning_quiz_window_started／_lightning_quiz_window_ended 一致：
// 開始時間當下就算開始，結束時間那一分鐘內都還算作答中。

import { addDays, weekStartOf } from "./lightning-quiz-analytics.mjs";
import { parseQuizImportText } from "./quiz-import.mjs";

export const LIGHTNING_QUIZ_STAGE_LABELS = Object.freeze({
  draft: "準備中",
  scheduled: "已排程",
  live: "作答中",
  ended: "已結束"
});

function hhmmss(value) {
  const text = String(value || "");
  return text.length === 5 ? `${text}:00` : text;
}

// now：{ date: "YYYY-MM-DD", time: "HH:MM:SS" }（台灣時間）
export function lightningQuizStage(question, now) {
  if (!question || question.status !== "published") return "draft";
  const date = String(question.riseDate || "");
  const start = hhmmss(question.riseTimeStart);
  const end = hhmmss(question.riseTimeEnd);
  const time = hhmmss(now?.time);
  if (date < now.date || (date === now.date && time > end)) return "ended";
  if (date === now.date && time >= start) return "live";
  return "scheduled";
}

// ── 排程規則、日曆、文字匯入（#310）──────────────────────────────────────
// 規則：weekdays 用 ISO（1＝週一 … 7＝週日），預設一三五；timeStart/timeEnd 為 "HH:MM"。

export const DEFAULT_LIGHTNING_QUIZ_SETTINGS = Object.freeze({ weekdays: [1, 3, 5], timeStart: "07:00", timeEnd: "10:00" });

export function isoWeekday(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  if (!match) return 0;
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
  return ((day + 6) % 7) + 1;
}

// 還能排：日期在今天之後，或是今天但開始時間還沒到。
function slotStillAhead(date, timeStart, now) {
  return date > now.date || (date === now.date && hhmmss(timeStart) > hhmmss(now.time));
}

// 一天最多幾題（準備中＋已排程都算），跟 SQL 的 _lightning_quiz_assert_day_capacity 一致（#718）。
export const LIGHTNING_QUIZ_DAY_LIMIT = 5;

// 同一天的題目順序：已排程在前，再依開始時間、id（跟首頁、前三名的順序一致）。
function compareDayQuestions(a, b) {
  const published = Number(b.status === "published") - Number(a.status === "published");
  return published
    || hhmmss(a.riseTimeStart).localeCompare(hhmmss(b.riseTimeStart))
    || String(a.id ?? "").localeCompare(String(b.id ?? ""));
}

// 日曆：從本週一起 weeks 週，只列規則裡的星期。一格列出那天每一題（#718）；
// question 是排第一的那題（相容舊的呼叫端）。
export function buildLightningQuizCalendar({ weekdays, questions, now, weeks = 4 }) {
  const days = [...new Set((weekdays || []).map(Number))].filter(d => d >= 1 && d <= 7).sort((a, b) => a - b);
  const byDate = new Map();
  (Array.isArray(questions) ? questions : []).forEach(question => {
    if (!byDate.has(question.riseDate)) byDate.set(question.riseDate, []);
    byDate.get(question.riseDate).push(question);
  });
  byDate.forEach(list => list.sort(compareDayQuestions));
  const start = weekStartOf(now.date);
  return Array.from({ length: weeks }, (_, weekIndex) => {
    const weekStart = addDays(start, weekIndex * 7);
    return {
      weekStart,
      days: days.map(weekday => {
        const date = addDays(weekStart, weekday - 1);
        const list = byDate.get(date) || [];
        const question = list[0] || null;
        const past = date < now.date;
        return {
          date,
          question,
          stage: question ? lightningQuizStage(question, now) : null,
          questions: list.map(item => ({ question: item, stage: lightningQuizStage(item, now) })),
          past,
          missing: !list.length && !past,
          full: list.length >= LIGHTNING_QUIZ_DAY_LIMIT
        };
      })
    };
  });
}

const DATE_LINE = /^日期\s*[:：]\s*(.+)$/;
const TIME_LINE = /^時段\s*[:：]\s*(\d{1,2}):(\d{2})\s*[-–~～至到]\s*(\d{1,2}):(\d{2})$/;

function pad2(value) {
  return String(value).padStart(2, "0");
}

function validDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? `${year}-${pad2(month)}-${pad2(day)}`
    : "";
}

// 「10/9」這種沒寫年份的日期：取今天以後最近的那一個（今年已經過了就是明年）。
export function resolveImportDate(text, today) {
  const value = String(text || "").trim();
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value);
  if (match) return validDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})[/.-](\d{1,2})$/.exec(value);
  if (!match) return "";
  const year = Number(String(today).slice(0, 4));
  const thisYear = validDate(year, Number(match[1]), Number(match[2]));
  if (thisYear && thisYear >= today) return thisYear;
  return validDate(year + 1, Number(match[1]), Number(match[2]));
}

const ARROW_LINE = /^▶️?\s*(.*)$/;
// ▶️ 後面的日期可以帶星期，例如「▶️11/30（一）」
const ARROW_DATE = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[/.-]\d{1,2})\s*(?:[(（]\s*(?:週|星期)?[一二三四五六日天]\s*[)）])?$/;
const IMPORT_OPTIONS = { mergeMatchingRight: true, allowMenu: true };

function parseTimeLine(line) {
  const match = TIME_LINE.exec(line);
  if (!match) return null;
  const timeStart = `${pad2(match[1])}:${match[2]}`;
  const timeEnd = `${pad2(match[3])}:${match[4]}`;
  if (timeStart >= timeEnd || Number(match[1]) > 23 || Number(match[3]) > 23) {
    return { error: `時段「${line.replace(/^時段\s*[:：]\s*/, "")}」不正確，結束時間要晚於開始時間` };
  }
  return { timeStart, timeEnd };
}

// 出題同工的寫法（#728）：每個「▶️日期」開一題，到下一個 ▶️ 之前都屬於這一題（中間的空行是題幹分段，
// 不是分題）；▶️ 下面可以加一行「時段：」。題目沒寫題型標籤就看 👈 有幾個決定單選或多選。
function parseArrowImportText(lines, { today }) {
  const segments = [];
  lines.forEach(line => {
    const arrow = ARROW_LINE.exec(line);
    if (arrow) segments.push({ dateText: arrow[1].trim(), lines: [] });
    else if (segments.length) segments[segments.length - 1].lines.push(line);
    else if (line) segments.push({ dateText: null, lines: [line] }); // 第一個 ▶️ 之前的文字
  });
  const items = [];
  const errors = [];
  segments.forEach((segment, index) => {
    const number = index + 1;
    if (segment.dateText === null) {
      errors.push({ number, message: "第一個 ▶️ 之前的文字不屬於任何一題，請刪掉或在上面加一行 ▶️日期" });
      return;
    }
    const dateMatch = ARROW_DATE.exec(segment.dateText);
    const date = dateMatch ? resolveImportDate(dateMatch[1], today) : "";
    if (!date) {
      errors.push({ number, message: `看不懂日期「${segment.dateText}」，請寫成 ▶️10/9 或 ▶️2026-10-09` });
      return;
    }
    const body = segment.lines.filter(Boolean);
    let timeStart = null;
    let timeEnd = null;
    while (body.length && TIME_LINE.test(body[0])) {
      const time = parseTimeLine(body.shift());
      if (time.error) {
        errors.push({ number, message: time.error });
        return;
      }
      ({ timeStart, timeEnd } = time);
    }
    if (!body.length) {
      errors.push({ number, message: "缺少題目內容" });
      return;
    }
    // 題幹分段之間的空行已經拿掉，整題交給同一個 parser（題型標籤、👈、「答案：」都在那裡處理）
    const parsed = parseQuizImportText(body.join("\n"), { ...IMPORT_OPTIONS, allowArrowMarks: true });
    if (parsed.errors.length) {
      errors.push({ number, message: parsed.errors[0].message });
      return;
    }
    const { type, payload, answerKey } = parsed.questions[0];
    items.push({ number, date, timeStart, timeEnd, question: { type, payload, answerKey } });
  });
  return { items, errors };
}

// 解析貼上的文字：每題之間空一行；題目前面可以加「日期：10/9」「時段：12:00-13:00」。
// 只有日期／時段、沒有題目的段落是標題（#718）：套用到下面每一題，直到下一個標題；
// 題目自己寫的日期／時段優先。題目本身的格式跟小測驗的文字匯入一樣（quiz-import.mjs）。
// 文字裡只要有一行 ▶️ 開頭，就改用出題同工的寫法解析（#728）。
export function parseLightningImportText(text, { today }) {
  const allLines = String(text || "").replace(/\r\n/g, "\n").split("\n").map(line => line.trim());
  if (allLines.some(line => ARROW_LINE.test(line))) return parseArrowImportText(allLines, { today });
  const blocks = String(text || "").replace(/\r\n/g, "\n").split(/\n\s*\n+/).map(block => block.trim()).filter(Boolean);
  const items = [];
  const errors = [];
  let heading = { date: null, timeStart: null, timeEnd: null };
  blocks.forEach((block, blockIndex) => {
    const number = blockIndex + 1;
    const lines = block.split("\n").map(line => line.trim()).filter(Boolean);
    let date = null;
    let timeStart = null;
    let timeEnd = null;
    while (lines.length && (DATE_LINE.test(lines[0]) || TIME_LINE.test(lines[0]))) {
      const line = lines.shift();
      const dateMatch = DATE_LINE.exec(line);
      if (dateMatch) {
        date = resolveImportDate(dateMatch[1], today);
        if (!date) {
          errors.push({ number, message: `看不懂日期「${dateMatch[1].trim()}」，請寫成 10/9 或 2026-10-09` });
          return;
        }
        continue;
      }
      const time = parseTimeLine(line);
      if (time.error) {
        errors.push({ number, message: time.error });
        return;
      }
      ({ timeStart, timeEnd } = time);
    }
    if (!lines.length) {
      // 標題段落：新的日期會換掉上一個標題的時段，除非這個標題自己也寫了時段
      heading = date
        ? { date, timeStart, timeEnd }
        : { ...heading, timeStart, timeEnd };
      return;
    }
    if (!date) date = heading.date;
    if (!timeStart) { timeStart = heading.timeStart; timeEnd = heading.timeEnd; }
    // 雲柱配對題可以多對一（#588）：右邊文字相同的列共用同一個點；選單題（#612）只有雲柱才有
    const parsed = parseQuizImportText(lines.join("\n"), IMPORT_OPTIONS);
    if (parsed.errors.length) {
      errors.push({ number, message: parsed.errors[0].message });
      return;
    }
    if (parsed.questions.length !== 1) {
      errors.push({ number, message: "每一題之間要空一行" });
      return;
    }
    const { type, payload, answerKey } = parsed.questions[0];
    items.push({ number, date, timeStart, timeEnd, question: { type, payload, answerKey } });
  });
  return { items, errors };
}

// 排日期：有寫日期的照寫的（同一天可以多題，連同已經有的最多 LIGHTNING_QUIZ_DAY_LIMIT 題，#718）；
// 沒寫的依序填進接下來還空著（一題都沒有）、而且還沒開始的規則日。
// existingDates：已經有的題目（準備中或已排程）的日期，同一天有幾題就出現幾次。
export function planLightningImport(items, { existingDates, settings, now }) {
  const rule = settings || DEFAULT_LIGHTNING_QUIZ_SETTINGS;
  const weekdays = new Set((rule.weekdays || []).map(Number));
  const counts = new Map();
  (existingDates || []).forEach(date => counts.set(date, (counts.get(date) || 0) + 1));
  const countOf = date => counts.get(date) || 0;
  const plan = [];
  const errors = [];
  const timesOf = item => ({ timeStart: item.timeStart || rule.timeStart, timeEnd: item.timeEnd || rule.timeEnd });

  (items || []).filter(item => item.date).forEach(item => {
    const times = timesOf(item);
    if (countOf(item.date) >= LIGHTNING_QUIZ_DAY_LIMIT) {
      errors.push({ number: item.number, message: `${item.date} 已經排滿 ${LIGHTNING_QUIZ_DAY_LIMIT} 題了` });
    } else if (!slotStillAhead(item.date, times.timeStart, now)) {
      errors.push({ number: item.number, message: `${item.date} ${times.timeStart} 已經過了` });
    } else {
      counts.set(item.date, countOf(item.date) + 1);
      plan.push({ ...item, ...times, pinned: true, date: item.date });
    }
  });

  let cursor = now.date;
  (items || []).filter(item => !item.date).forEach(item => {
    const times = timesOf(item);
    let date = cursor;
    for (let guard = 0; guard < 400; guard += 1, date = addDays(date, 1)) {
      if (weekdays.has(isoWeekday(date)) && !countOf(date) && slotStillAhead(date, times.timeStart, now)) break;
    }
    if (!weekdays.has(isoWeekday(date)) || countOf(date)) {
      errors.push({ number: item.number, message: "找不到可以排的日子，請確認排程規則" });
      return;
    }
    counts.set(date, 1);
    cursor = date;
    plan.push({ ...item, ...times, pinned: false, date });
  });

  plan.sort((a, b) => a.date.localeCompare(b.date) || a.timeStart.localeCompare(b.timeStart) || a.number - b.number);
  return { plan, errors };
}

// 複製成新題：沿用題型、題目（含附圖）、正解、詳解與時段，日期留空讓管理員重新選。
export function copyLightningQuizQuestion(question) {
  return {
    id: null,
    riseDate: "",
    riseTimeStart: question?.riseTimeStart || "",
    riseTimeEnd: question?.riseTimeEnd || "",
    questionType: question?.questionType,
    payload: question?.payload,
    answerKey: question?.answerKey,
    explanation: question?.explanation || ""
  };
}
