import { csvCell } from "./csv-cell.mjs";

export const TAIWAN_TIME_ZONE = "Asia/Taipei";

// 格式器只建一次：大測驗完整作答一匯出就是幾萬列，每列各建一個會卡住畫面幾十秒（#814）。
const TAIWAN_PARTS_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TAIWAN_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23"
});

// 用 formatToParts 自己拼字串：zh-TW 的 .format() 輸出（日期與時間之間的空白字元）
// 會隨 ICU 版本不同，Node 20 與 Node 24、各家瀏覽器都可能不一樣。
export function taiwanDateTimeParts(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = TAIWAN_PARTS_FORMAT.formatToParts(date);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

export function formatTaiwanDateTime(value = new Date()) {
  const parts = taiwanDateTimeParts(value);
  if (!parts) return "";
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/**
 * CSV cannot declare an Excel column width. A bare date-time is auto-coerced
 * to an Excel date serial and narrow columns render it as "########". The
 * invisible zero-width prefix keeps the exported value as readable text in
 * Excel without changing what the user sees in the cell.
 */
export function formatTaiwanExportDateTime(value = new Date()) {
  const dateTime = formatTaiwanDateTime(value);
  const minutePrecision = dateTime.slice(0, 16);
  return minutePrecision ? `\u200B${minutePrecision}` : "";
}

// 大測驗匯出用的格式（#814，維護者指定）：時間在前、四位數年份，中間兩個空格。
// 空值要先擋掉：new Date(null) 是 1970 年，不是無效日期。
export function formatTaiwanTimeFirst(value) {
  const parts = value ? taiwanDateTimeParts(value) : null;
  if (!parts) return "";
  return `${parts.hour}:${parts.minute}:${parts.second}  ${parts.year}/${parts.month}/${parts.day}`;
}

// 放進 CSV 的版本：零寬前綴的理由同 formatTaiwanExportDateTime。
export function formatTaiwanExportTimeFirst(value) {
  const text = formatTaiwanTimeFirst(value);
  return text ? `\u200B${text}` : "";
}

export function formatTaiwanDate(value = new Date()) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  const parts = taiwanDateTimeParts(value);
  return parts ? `${parts.year}-${parts.month}-${parts.day}` : "";
}

export function prependTaiwanExportTime(csvContent, exportedAt = new Date()) {
  if (!csvContent) return "";
  const exportTime = formatTaiwanExportDateTime(exportedAt);
  return [
    [csvCell("匯出時間（台灣時間）"), csvCell(exportTime)].join(","),
    csvContent
  ].join("\n");
}
