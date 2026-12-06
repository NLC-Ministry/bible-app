// 小測驗題目匯入 parser：把管理員貼上的純文字（或讀出來的檔案內容）轉成
// quiz-question-types.mjs 認得的型別化題目格式。純函式、不碰 DOM，方便測試。
//
// 樣板格式（空行分隔每一題，第一行是 [類型] 標籤）：
//   [單選] 題目文字
//   A. 選項一
//   B. 選項二
//   答案：B
//
//   [是非] 敘述文字
//   答案：對
//
//   [多選] 題目文字
//   A. 選項一
//   B. 選項二
//   答案：A,C
//
//   [配對] 題目文字            -- 每行一組「正確配對」，不用另外寫答案
//   亞伯拉罕｜吾珥
//   摩西｜米甸
//
//   [排序] 題目文字            -- 每行依「正確順序」列出，不用另外寫答案
//   創造天地
//   挪亞洪水
//
//   [選單] 題目文字            -- 雲柱才有（#612）：每行「項目｜正確數量」，干擾項寫 0
//   牛｜7
//   豬｜0
//
// 單選／多選的題幹可以寫好幾行（第一個選項之前都是題幹）。雲柱另外接受出題同工的寫法
// （allowArrowMarks，#728）：選項後面加 👈 標正解、可以不寫題型標籤、選項字母後可以沒標點：
//   下列哪些人是利未支派的？
//   A亞倫👈
//   B約書亞
//   C摩西👈
// 雲柱也接受數字編號的選項（#751）：「1. 選項」「1、選項」「１．選項」，數字後面一定要有標點。

import { MENU_MAX_QUANTITY } from "./quiz-question-types.mjs";

const TYPE_TAG_TO_TYPE = {
  "單選": "single",
  "多選": "multiple",
  "是非": "truefalse",
  "配對": "matching",
  "排序": "ordering",
  "選單": "menu"
};

const TRUE_WORDS = new Set(["對", "是", "true", "t", "yes", "y", "正確"]);
const FALSE_WORDS = new Set(["錯", "否", "false", "f", "no", "n", "錯誤"]);

function splitBlocks(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n+/)
    .map(block => block.trim())
    .filter(Boolean);
}

function splitLines(block) {
  return block.split("\n").map(line => line.trim()).filter(Boolean);
}

function parseOptionLine(line) {
  const match = line.match(/^([A-Za-z])[.、)]\s*(.+)$/);
  return match ? { letter: match[1].toUpperCase(), text: match[2].trim() } : null;
}

function toHalfWidthDigits(value) {
  return String(value).replace(/[０-９]/g, digit => String.fromCharCode(digit.charCodeAt(0) - 0xFEE0));
}

// 出題同工的寫法（#728）：字母後面可以是全形標點、空白，或直接接文字（「A亞倫」）。
// 沒標點時只認大寫、而且下一個字不是英文字母，免得把英文單字的開頭當成選項。
// 數字編號（#751）一定要接標點、標點後面不能又是數字，免得「10條誡命」「1.5 倍」「3：16 節」被當成選項。
// seq 是選項的順位（A／1 都是 0），用來檢查連號；letter 是「答案：」要對的編號。
function parseLooseOptionLine(line) {
  const match = line.match(/^([A-Za-z])\s*[.、．)）:：]\s*(.+)$/) || line.match(/^([A-Z])(?![A-Za-z])\s*(.+)$/);
  if (match) {
    const letter = match[1].toUpperCase();
    return { letter, text: match[2].trim(), kind: "letter", seq: letter.charCodeAt(0) - 65 };
  }
  const numbered = line.match(/^([0-9０-９]{1,2})\s*[.、．)）:：](?![0-9０-９])\s*(.+)$/);
  const number = numbered ? Number(toHalfWidthDigits(numbered[1])) : 0;
  return number > 0 ? { letter: String(number), text: numbered[2].trim(), kind: "number", seq: number - 1 } : null;
}

// 選項後面的 👈（可帶膚色）＝正解
const ANSWER_MARK = /\s*👈[\u{1F3FB}-\u{1F3FF}]?\s*$/u;

function parseAnswerLine(line) {
  const match = line.match(/^答案[:：]\s*(.+)$/);
  return match ? match[1].trim() : null;
}

// 第一行一定是題幹；選項從第一個選項行開始。寬鬆寫法優先找「A 後面接著 B」（或「1 後面接著 2」），
// 題幹裡剛好有一行以 A／1 開頭時不會被切走；找不到才退回第一個 A／1（之後的跳號會被報出來）。
function findOptionsStart(lines, parseOption, loose) {
  let firstA = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const option = parseOption(lines[index]);
    if (!option) continue;
    if (!loose) return index;
    if (option.seq !== 0) continue;
    const next = parseOption(lines[index + 1] || "");
    if (next?.kind === option.kind && next.seq === 1) return index;
    if (firstA === -1) firstA = index;
  }
  return firstA;
}

// type 是 null（沒寫題型標籤，只有 allowArrowMarks 時才會發生）：看正解有幾個決定單選或多選
function parseSingleOrMultiple(lines, type, { arrowMarks = false } = {}) {
  const parseOption = arrowMarks ? parseLooseOptionLine : parseOptionLine;
  const noOptionsMessage = arrowMarks
    ? "找不到選項（格式須為「A. 選項文字」或「1. 選項文字」）"
    : "找不到選項（格式須為「A. 選項文字」）";
  const start = findOptionsStart(lines, parseOption, arrowMarks);
  if (start === -1) throw new Error(noOptionsMessage);
  // #728：選項之前的行全部是題幹，分行保留
  const stem = lines.slice(0, start).join("\n");
  const options = [];
  const marked = [];
  let answerRaw = null;
  for (const line of lines.slice(start)) {
    const option = parseOption(line);
    if (option && arrowMarks && options.length && option.kind !== options[0].kind) {
      throw new Error(`同一題的選項不要混用字母（A. B.）和數字（1. 2.）編號：${line}`);
    }
    if (option && (!arrowMarks || option.seq === options.length)) {
      if (arrowMarks && ANSWER_MARK.test(option.text)) {
        option.text = option.text.replace(ANSWER_MARK, "");
        marked.push(options.length);
      }
      options.push(option);
      continue;
    }
    const answer = parseAnswerLine(line);
    if (answer) { answerRaw = answer; continue; }
    // 寬鬆寫法不悄悄丟掉看不懂的行（選項跳號、選項換行……）
    if (arrowMarks) throw new Error(`選項之後有看不懂的一行：${line}`);
  }
  if (!options.length) throw new Error(noOptionsMessage);
  if (marked.length && answerRaw) throw new Error("同一題不要同時用 👈 和「答案：」標正解");
  if (marked.some(index => !options[index].text)) throw new Error("👈 前面少了選項文字");

  const payload = { stem, options: options.map(option => option.text) };
  if (marked.length) {
    const resolvedType = type || (marked.length > 1 ? "multiple" : "single");
    if (resolvedType === "single" && marked.length > 1) throw new Error("單選題只能有一個 👈");
    return { type: resolvedType, payload, answerKey: resolvedType === "single" ? marked[0] : marked };
  }
  if (!answerRaw) {
    throw new Error(arrowMarks ? "找不到正解：在正確的選項後面加 👈，或寫一行「答案：B」" : "找不到答案（格式須為「答案：B」）");
  }

  // 數字編號的題目（#751）答案寫數字，全形也接受
  if (arrowMarks) answerRaw = toHalfWidthDigits(answerRaw);
  const letters = options.map(option => option.letter);
  const answerLetters = answerRaw.split(/[,、，\s]+/).filter(Boolean).map(value => value.toUpperCase());
  const resolvedType = type || (answerLetters.length > 1 ? "multiple" : "single");
  if (resolvedType === "single") {
    const index = letters.indexOf(answerRaw.toUpperCase());
    if (index === -1) throw new Error(`答案「${answerRaw}」不在選項字母中`);
    return { type: "single", payload, answerKey: index };
  }
  const indices = answerLetters.map(letter => {
    const index = letters.indexOf(letter);
    if (index === -1) throw new Error(`答案「${letter}」不在選項字母中`);
    return index;
  });
  if (!indices.length) throw new Error("多選題答案不可為空");
  return { type: "multiple", payload, answerKey: indices };
}

function parseTrueFalse(lines) {
  const stem = lines[0];
  const answerLine = lines.slice(1).map(parseAnswerLine).find(Boolean);
  if (!answerLine) throw new Error("找不到答案（格式須為「答案：對」或「答案：錯」）");
  const normalized = answerLine.trim().toLowerCase();
  if (TRUE_WORDS.has(normalized)) return { type: "truefalse", payload: { stem }, answerKey: true };
  if (FALSE_WORDS.has(normalized)) return { type: "truefalse", payload: { stem }, answerKey: false };
  throw new Error(`無法辨識是非答案「${answerLine}」`);
}

// mergeRight（雲柱才開，#588）：右邊文字相同的列共用同一個右邊點，變成多對一。
// 小測驗的存題驗證（0185）要求一對一，所以預設不合併。
function parseMatching(lines, questionIndex, { mergeRight = false } = {}) {
  const stem = lines[0];
  const pairLines = lines.slice(1);
  if (!pairLines.length) throw new Error("配對題至少需要一組「左｜右」");
  const left = [];
  const right = [];
  const answerKey = {};
  pairLines.forEach((line, pairIndex) => {
    const parts = line.split(/[｜|]/).map(part => part.trim()).filter(Boolean);
    if (parts.length !== 2) throw new Error(`配對行格式錯誤（須為「左文字｜右文字」）：${line}`);
    const leftId = `q${questionIndex}-L${pairIndex + 1}`;
    left.push({ id: leftId, text: parts[0] });
    let rightItem = mergeRight ? right.find(item => item.text === parts[1]) : null;
    if (!rightItem) {
      rightItem = { id: `q${questionIndex}-R${right.length + 1}`, text: parts[1] };
      right.push(rightItem);
    }
    answerKey[leftId] = rightItem.id;
  });
  return { type: "matching", payload: { stem, left, right }, answerKey };
}

// 選單題（#612）：數量 0～MENU_MAX_QUANTITY 的整數，正解只記數量 > 0 的項目
function parseMenu(lines, questionIndex) {
  const stem = lines[0];
  const itemLines = lines.slice(1);
  const items = [];
  const answerKey = {};
  itemLines.forEach((line, itemIndex) => {
    const parts = line.split(/[｜|]/).map(part => part.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error(`選單行格式錯誤（須為「項目｜數量」）：${line}`);
    const quantity = Number(parts[1]);
    if (!/^\d+$/.test(parts[1]) || quantity > MENU_MAX_QUANTITY) {
      throw new Error(`數量要是 0～${MENU_MAX_QUANTITY} 的整數：${line}`);
    }
    const id = `q${questionIndex}-I${itemIndex + 1}`;
    items.push({ id, text: parts[0] });
    if (quantity > 0) answerKey[id] = quantity;
  });
  if (items.length < 2) throw new Error("選單題至少需要 2 個項目");
  if (!Object.keys(answerKey).length) throw new Error("選單題至少要有一個項目的數量大於 0");
  return { type: "menu", payload: { stem, items }, answerKey };
}

function parseOrdering(lines, questionIndex) {
  const stem = lines[0];
  const itemLines = lines.slice(1);
  if (itemLines.length < 2) throw new Error("排序題至少需要 2 個項目");
  const items = itemLines.map((text, itemIndex) => ({ id: `q${questionIndex}-I${itemIndex + 1}`, text }));
  return { type: "ordering", payload: { stem, items }, answerKey: items.map(item => item.id) };
}

/**
 * @param {string} text 貼上的純文字或讀檔出來的字串
 * @param {{mergeMatchingRight?: boolean, allowMenu?: boolean, allowArrowMarks?: boolean}} [options] mergeMatchingRight：配對題右邊文字相同就合併成同一個點（雲柱用）；
 *   allowMenu：接受 [選單] 題（雲柱才有，小測驗的存題驗證不認得這個題型，#612）；
 *   allowArrowMarks：出題同工的寫法（雲柱用，#728）——單選／多選用 👈 標正解、選項字母後可以沒標點，
 *   沒寫題型標籤就當選擇題，看正解有幾個決定單選或多選
 * @returns {{questions: Array, errors: Array<{index:number, block:string, message:string}>}}
 */
export function parseQuizImportText(text, { mergeMatchingRight = false, allowMenu = false, allowArrowMarks = false } = {}) {
  const blocks = splitBlocks(text);
  const questions = [];
  const errors = [];

  blocks.forEach((block, blockIndex) => {
    const tagMatch = block.match(/^\[(.+?)\]\s*/);
    if (!tagMatch && !allowArrowMarks) {
      errors.push({ index: blockIndex, block, message: "找不到題型標籤，例如「[單選]」" });
      return;
    }
    const type = tagMatch ? TYPE_TAG_TO_TYPE[tagMatch[1].trim()] : null;
    if (tagMatch && !type) {
      errors.push({ index: blockIndex, block, message: `不認得的題型標籤「${tagMatch[1]}」` });
      return;
    }
    if (type === "menu" && !allowMenu) {
      errors.push({ index: blockIndex, block, message: "「選單」題型只有雲柱測驗能用" });
      return;
    }
    const lines = splitLines(tagMatch ? block.slice(tagMatch[0].length) : block);
    if (!lines.length) {
      errors.push({ index: blockIndex, block, message: "缺少題目內容" });
      return;
    }
    try {
      let parsed;
      const questionIndex = questions.length + 1;
      if (!type || type === "single" || type === "multiple") parsed = parseSingleOrMultiple(lines, type, { arrowMarks: allowArrowMarks });
      else if (type === "truefalse") parsed = parseTrueFalse(lines);
      else if (type === "matching") parsed = parseMatching(lines, questionIndex, { mergeRight: mergeMatchingRight });
      else if (type === "menu") parsed = parseMenu(lines, questionIndex);
      else parsed = parseOrdering(lines, questionIndex);
      questions.push({ id: `imported-${questionIndex}`, ...parsed, explanation: "", verseRef: "" });
    } catch (error) {
      errors.push({ index: blockIndex, block, message: error.message });
    }
  });

  return { questions, errors };
}
