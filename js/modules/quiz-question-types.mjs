// 小測驗／大測驗共用的「題型一～五」定義：資料形狀、渲染、DOM 綁定、正確性比對。
// 純函式模組，不依賴 window/state，方便兩邊呼叫也方便單元測試。

import { getOptionImages, getOptionRegions, optionRegionsAnswerHtml, questionImageHtml } from "./quiz-image.mjs";
//
// 題目正規化後的形狀（跟 exam_questions.payload / answer_key 同一套慣例）：
//   { id, type, payload: {...}, answerKey, explanation, verseRef }
// 作答回應（response）依題型：
//   truefalse  boolean
//   single     number（選項索引）
//   multiple   number[]（選項索引，順序無關）
//   matching   { [leftId]: rightId }
//   ordering   string[]（item id 依作答排列順序）
//   menu       { [itemId]: 數量 }（只記數量 > 0 的項目；雲柱才有，#612）
//   fill       string（會友自己輸入；answerKey 是可接受答案的字串陣列；雲柱才有，#762）

export const QUESTION_TYPES = ["truefalse", "single", "multiple", "matching", "ordering", "menu", "fill"];

export const QUESTION_TYPE_LABELS = {
  truefalse: "是非",
  single: "單選",
  multiple: "多選",
  matching: "配對",
  ordering: "排序",
  menu: "選單",
  fill: "填空"
};

// 填空題（#762）作答的長度上限（伺服器超過 200 字直接判錯）
export const FILL_MAX_LENGTH = 100;

// 全形 ＇ 不轉（SQL 端的 translate 也沒轉），兩邊才一致
const FULLWIDTH = /[\uFF01-\uFF06\uFF08-\uFF5E]/g;

/**
 * 填空答案的整理，和 SQL 的 public._lightning_quiz_fill_normalize 一致：全形英數符號轉半形、
 * 去掉所有空白、去掉數字的千分位逗號、英文轉小寫。
 */
export function normalizeFillAnswer(value) {
  return String(value ?? "")
    .replace(FULLWIDTH, character => String.fromCharCode(character.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, "")
    .replace(/\s+/g, "")
    .toLowerCase()
    .replace(/(\d),(?=\d{3}(\D|$))/g, "$1");
}

/** 填空判分（和 SQL 的 public._lightning_quiz_fill_matches 一致）；純數字正解後面接單位也算對。 */
export function isFillAnswerCorrect(answerKey, response) {
  if (!Array.isArray(answerKey) || typeof response !== "string" || response.length > 200) return false;
  const answer = normalizeFillAnswer(response);
  if (!answer) return false;
  return answerKey.some(accepted => {
    if (typeof accepted !== "string") return false;
    const key = normalizeFillAnswer(accepted);
    if (!key) return false;
    if (answer === key) return true;
    return /^\d+(\.\d+)?$/.test(key) && answer.startsWith(key) && !/^[0-9.]/.test(answer.slice(key.length));
  });
}

// 填空的單位（#764）：顯示在作答框後面，例如「舍克勒」
export const FILL_UNIT_MAX_LENGTH = 10;

/**
 * 後台存檔時替填空題 payload 加的欄位（#764）：可接受的答案整理後都是整數 → numericOnly
 * （會友的作答框只能打數字）；有填單位 → unit。會友交卷前拿不到正解，只能靠 payload 判斷。
 */
export function fillPayloadExtras(answerKey, unit) {
  const extras = {};
  const answers = Array.isArray(answerKey) ? answerKey : [];
  if (answers.length && answers.every(answer => typeof answer === "string" && /^\d+$/.test(normalizeFillAnswer(answer)))) {
    extras.numericOnly = true;
  }
  const trimmed = String(unit ?? "").trim().slice(0, FILL_UNIT_MAX_LENGTH);
  if (trimmed) extras.unit = trimmed;
  return extras;
}

/** 只能輸入數字的作答框（#764）：全形數字轉半形，其他字元都拿掉。 */
export function sanitizeFillNumericInput(value) {
  return String(value ?? "")
    .replace(/[\uFF10-\uFF19]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xFEE0))
    .replace(/\D+/g, "");
}

function fillUnit(payload) {
  return typeof payload?.unit === "string" ? payload.unit.trim() : "";
}

/** 填空的答案後面接單位（#764），例如「630 舍克勒」 */
export function withFillUnit(text, payload) {
  const unit = fillUnit(payload);
  return unit ? `${text} ${unit}` : text;
}

/** 後台填的可接受答案（一行一個）→ 去前後空白、空行和重複。 */
export function fillAnswerList(value) {
  const lines = Array.isArray(value) ? value : String(value ?? "").split(/\r?\n/);
  return [...new Set(lines.map(line => String(line ?? "").trim()).filter(Boolean))];
}

// 選單題（#612）每個項目的數量上限：所有題目一樣，不讓出題者每題自訂（上限會洩漏答案）
export const MENU_MAX_QUANTITY = 20;

// 選單題的作答／正解只留數量 > 0 的項目，{I1: 0} 跟沒選一樣
export function menuQuantities(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  Object.entries(value).forEach(([id, quantity]) => {
    const number = Number(quantity);
    if (Number.isFinite(number) && number > 0) out[id] = number;
  });
  return out;
}

export function isSupportedQuestionType(type) {
  return QUESTION_TYPES.includes(type);
}

/** 把一個作答結果轉成人看得懂的文字，給完成後的檢討畫面用。response 為 null/undefined 時顯示「未作答」。 */
export function formatResponseForDisplay(type, payload, response) {
  if (response == null) return "未作答";
  switch (type) {
    case "truefalse":
      return response ? "對" : "錯";
    case "single":
      return (payload.options || [])[response] ?? "未作答";
    case "multiple": {
      const labels = (Array.isArray(response) ? response : []).map(index => (payload.options || [])[index]).filter(Boolean);
      return labels.length ? labels.join("、") : "未作答";
    }
    case "matching": {
      const leftText = id => (payload.left || []).find(item => item.id === id)?.text ?? id;
      const rightText = id => (payload.right || []).find(item => item.id === id)?.text ?? id;
      const pairs = Object.entries(response || {}).map(([leftId, rightId]) => `${leftText(leftId)}→${rightText(rightId)}`);
      return pairs.length ? pairs.join("、") : "未作答";
    }
    case "ordering": {
      const text = id => (payload.items || []).find(item => item.id === id)?.text ?? id;
      const order = Array.isArray(response) ? response.map(text) : [];
      return order.length ? order.join(" → ") : "未作答";
    }
    case "fill":
      // 作答是字串；正解是可接受答案的陣列（後台顯示正解時也走這裡）
      if (Array.isArray(response)) return response.length ? response.map(answer => withFillUnit(answer, payload)).join("、") : "未作答";
      return typeof response === "string" && response.trim() ? withFillUnit(response.trim(), payload) : "未作答";
    case "menu": {
      const chosen = Object.entries(menuQuantities(response));
      const text = id => (payload.items || []).find(item => item.id === id)?.text ?? id;
      return chosen.length ? chosen.map(([id, quantity]) => `${text(id)} ×${quantity}`).join("、") : "未作答";
    }
    default:
      return "未作答";
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[character]));
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => deepEqual(value, b[index]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length || aKeys.some((key, index) => key !== bKeys[index])) return false;
    return aKeys.every(key => deepEqual(a[key], b[key]));
  }
  return false;
}

export function shuffleItems(items, random = Math.random) {
  const shuffled = Array.isArray(items) ? [...items] : [];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

/**
 * 同一個 seed 永遠產生同一串亂數（FNV-1a 雜湊 + mulberry32），讓同一位會友
 * 重新整理／續答時選項順序不會跳動；不同會友 seed 不同，順序也就不同。
 * seed 為空時退回 Math.random（後台預覽每次看不同排列）。
 */
export function createSeededRandom(seed) {
  if (seed == null || seed === "") return Math.random;
  let state = 0x811c9dc5;
  for (const character of String(seed)) {
    state ^= character.codePointAt(0);
    state = Math.imul(state, 0x01000193);
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 洗幾次、留「送分程度」最低的那一種；score 為 0 就提早收工。
function pickLeastGivenAway(length, random, score, attempts = 50) {
  const indices = Array.from({ length }, (_, index) => index);
  let best = null;
  let bestScore = Infinity;
  for (let attempt = 0; attempt < attempts && bestScore > 0; attempt += 1) {
    const candidate = shuffleItems(indices, random);
    const candidateScore = score(candidate);
    if (candidateScore < bestScore) {
      best = candidate;
      bestScore = candidateScore;
    }
  }
  return best || indices;
}

// 排序題：payload.items 是照正解順序存的（三個出題來源都是 answerKey = items.map(id)）。
// 一開始的排列不能有任何項目已經在正確位置，其次盡量少出現「前後兩項已經接對」。
export function arrangeOrderingItems(items, random = Math.random) {
  const list = Array.isArray(items) ? items : [];
  const order = pickLeastGivenAway(list.length, random, permutation => {
    let fixed = 0;
    let adjacent = 0;
    permutation.forEach((original, position) => {
      if (original === position) fixed += 1;
      if (position > 0 && permutation[position - 1] + 1 === original) adjacent += 1;
    });
    return fixed * list.length + adjacent;
  });
  return order.map(index => list[index]);
}

// 雲柱的多對一配對題（#588）：右邊文字相同的列在出題時已合併成同一個點，
// 所以右邊比左邊少；只有這種題目作答時一個右邊點可以接多條線。
export function isManyToOneMatching(payload) {
  const leftCount = Array.isArray(payload?.left) ? payload.left.length : 0;
  const rightCount = Array.isArray(payload?.right) ? payload.right.length : 0;
  return rightCount > 0 && rightCount < leftCount;
}

// 配對題：payload 慣例是 left[i] 配 right[i]。左欄照常打亂，右欄再排成
// 盡量沒有任何一列「左右兩格剛好是一對」。左右數量不同（多對一）時沒有
// 這個對應，右欄直接打亂。
export function arrangeMatchingColumns(left, right, random = Math.random) {
  const leftList = Array.isArray(left) ? left : [];
  const rightList = Array.isArray(right) ? right : [];
  const leftOrder = shuffleItems(leftList.map((_, index) => index), random);
  const rightOrder = rightList.length !== leftList.length
    ? shuffleItems(rightList.map((_, index) => index), random)
    : pickLeastGivenAway(rightList.length, random, permutation =>
      permutation.filter((original, row) => original === leftOrder[row]).length);
  return {
    left: leftOrder.map(index => leftList[index]),
    right: rightOrder.map(index => rightList[index])
  };
}

/**
 * 把題目轉成統一的型別化格式。已經是新格式的原樣通過（驗證 type 合法）；
 * 舊版 AI 產生的純單選格式 {id, question, options, correctIndex, explanation, verseRef}
 * 自動轉換成 { type:'single', payload:{stem, options}, answerKey:correctIndex }，
 * 讓舊資料在新的渲染/判分邏輯下照樣能用。
 */
export function normalizeQuestion(raw) {
  if (!raw || typeof raw !== "object") throw new Error("invalid_question");

  if (raw.type) {
    if (!isSupportedQuestionType(raw.type)) throw new Error(`unsupported_question_type:${raw.type}`);
    if (!raw.payload || typeof raw.payload !== "object") throw new Error("invalid_question_payload");
    return {
      id: String(raw.id ?? ""),
      type: raw.type,
      payload: raw.payload,
      answerKey: raw.answerKey !== undefined ? raw.answerKey : (raw.answer_key ?? null),
      explanation: raw.explanation || "",
      verseRef: raw.verseRef || "",
      // #590：發佈後更正過正解才帶這個欄位（伺服器回 true/false）
      ...(raw.answerCorrected ? { answerCorrected: true } : {})
    };
  }

  // 注意：伺服器（quiz_questions_for_member）在作答前會把 correctIndex 拿掉
  // 才回傳給會友，所以不能拿 correctIndex 存不存在當作「是不是舊格式」的判斷
  // 依據——只能靠 options/question 這兩個一定會在的欄位辨認。
  if (Array.isArray(raw.options) && typeof raw.question === "string") {
    return {
      id: String(raw.id ?? ""),
      type: "single",
      payload: { stem: raw.question, options: raw.options.map(String) },
      answerKey: Number.isInteger(raw.correctIndex) ? raw.correctIndex : null,
      explanation: raw.explanation || "",
      verseRef: raw.verseRef || "",
      ...(raw.answerCorrected ? { answerCorrected: true } : {})
    };
  }

  throw new Error("unrecognized_question_shape");
}

/** 這次作答是否已經填完（可以進下一題/送出），不判斷對錯。 */
export function isResponseComplete(type, response, payload = {}) {
  switch (type) {
    case "truefalse":
      return response === true || response === false;
    case "single":
      return Number.isInteger(response) && response >= 0;
    case "multiple":
      return Array.isArray(response) && response.length > 0;
    case "matching": {
      const expected = Array.isArray(payload.left) ? payload.left.length : 0;
      return response && typeof response === "object" && !Array.isArray(response)
        && Object.keys(response).length === expected
        && Object.values(response).every(value => value != null && value !== "");
    }
    case "ordering": {
      const expected = Array.isArray(payload.items) ? payload.items.length : 0;
      return Array.isArray(response) && response.length === expected;
    }
    case "menu":
      return Object.keys(menuQuantities(response)).length > 0;
    case "fill":
      return typeof response === "string" && response.trim().length > 0;
    default:
      return false;
  }
}

/**
 * 跟 SQL 端 public._quiz_answer_is_correct 邏輯一致的客戶端鏡射版本，
 * 只用來做即時 UI 回饋；正式分數一律以伺服器判定為準。
 */
export function isAnswerCorrect(type, answerKey, response) {
  if (answerKey == null || response == null) return false;
  if (type === "truefalse" || type === "single" || type === "matching" || type === "ordering") {
    return deepEqual(answerKey, response);
  }
  if (type === "multiple") {
    const a = Array.isArray(answerKey) ? [...answerKey].sort() : [];
    const b = Array.isArray(response) ? [...response].sort() : [];
    return a.length === b.length && a.every((value, index) => String(value) === String(b[index]));
  }
  if (type === "menu") return deepEqual(menuQuantities(answerKey), menuQuantities(response));
  if (type === "fill") return isFillAnswerCorrect(answerKey, response);
  return false;
}

/**
 * 單選／多選要不要打亂選項（#687）：payload.shuffleOptions === false 才照出題順序，
 * 沒有這個欄位＝打亂（既有題目行為不變）。排序、連連看、選單題不看這個設定。
 */
export function shouldShuffleOptions(payload) {
  return !(payload && payload.shuffleOptions === false);
}

// 顯示順序打亂，但 value 仍是原本的選項索引——作答格式、判分、檢討畫面都不受影響。
// images（#709，getOptionImages 的結果）：有任何選項帶圖就整題改成圖卡，點圖卡＝選取；
// 作答時圖卡不顯示選項文字（認圖題才不會洩漏答案），沒有圖的選項卡片才顯示文字。
// 放大鈕放在 label 外面，點它只放大、不會選取。
function renderOptionsList(id, options, multiple, random, shuffle = true, images = null) {
  const inputType = multiple ? "checkbox" : "radio";
  const name = multiple ? `q-${id}[]` : `q-${id}`;
  const indexed = (options || []).map((option, optionIndex) => ({ option, optionIndex }));
  const ordered = shuffle ? shuffleItems(indexed, random) : indexed;
  const input = optionIndex => `<input type="${inputType}" name="${escapeHtml(name)}" value="${optionIndex}">`;
  if (!images) {
    return `<div class="daily-quiz-options">
    ${ordered.map(({ option, optionIndex }) => `
      <label>${input(optionIndex)}<span>${escapeHtml(option)}</span></label>
    `).join("")}
  </div>`;
  }
  return `<div class="daily-quiz-options daily-quiz-options--images">
    ${ordered.map(({ option, optionIndex }, position) => {
      const image = images[optionIndex];
      const alt = `圖片選項 ${position + 1}`;
      return image
        ? `<div class="daily-quiz-option-card">
        <label>${input(optionIndex)}<span class="daily-quiz-option-card__media"><img src="${escapeHtml(image.src)}" alt="${alt}" loading="lazy" decoding="async"></span></label>
        <button type="button" class="daily-quiz-option-card__zoom" data-quiz-image-open data-quiz-image-fit data-quiz-image-src="${escapeHtml(image.src)}" data-quiz-image-alt="${alt}" aria-label="放大${alt}">放大</button>
      </div>`
        : `<div class="daily-quiz-option-card daily-quiz-option-card--text">
        <label>${input(optionIndex)}<span class="daily-quiz-option-card__text">${escapeHtml(option)}</span></label>
      </div>`;
    }).join("")}
  </div>`;
}

// 排序題沿用大測驗「事件排序」的積木（index.css 的 .exam-order-*）：待排序區打亂、
// 作答區一開始是空的；點一下加入作答區，也可以拖進作答區指定位置、在作答區內
// 拖動換位、拖回待排序區或按 ✕ 移回。
const ORDER_EMPTY_ANSWER = "拖曳項目到這裡排序";
const ORDER_EMPTY_POOL = "已全部放入作答區";

function orderChipHtml(item, answerIndex) {
  const inAnswer = answerIndex != null;
  return `<div class="exam-order-chip" data-item-id="${escapeHtml(item.id)}" data-pool-index="${item.poolIndex}">
    ${inAnswer ? `<span class="exam-order-num">${answerIndex + 1}</span>` : '<span class="exam-order-chip__grip">⠿</span>'}
    <span class="exam-order-chip__text">${escapeHtml(item.text)}</span>
    ${inAnswer ? '<button type="button" class="exam-chip-remove" aria-label="移回待排序">✕</button>' : ""}
  </div>`;
}

function orderZoneHtml(chipsHtml, emptyText) {
  return chipsHtml.length ? chipsHtml.join("") : `<span class="exam-order-empty">${emptyText}</span>`;
}

// 選單題（#612）照點餐 App：一開始只有「＋」，選了之後變成「− 數量 ＋」；
// 數量為 0 時用 CSS（data-qty="0"）把「−」和數量藏起來。
function menuItemHtml(item) {
  const name = escapeHtml(item.text);
  return `<div class="daily-quiz-menu__item" data-menu-item-id="${escapeHtml(item.id)}" data-qty="0">
    <span class="daily-quiz-menu__name">${name}</span>
    <div class="daily-quiz-menu__stepper">
      <button type="button" class="daily-quiz-menu__btn" data-menu-dec aria-label="減少「${name}」">−</button>
      <span class="daily-quiz-menu__qty" data-menu-qty aria-live="polite">0</span>
      <button type="button" class="daily-quiz-menu__btn" data-menu-inc aria-label="增加「${name}」">＋</button>
    </div>
  </div>`;
}

function menuSummaryText(quantities) {
  const values = Object.values(quantities);
  if (!values.length) return "還沒有選任何項目";
  return `已選 ${values.length} 項，共 ${values.reduce((sum, value) => sum + value, 0)} 個`;
}

/**
 * 渲染一題的 <fieldset> HTML；不含送出按鈕（由呼叫端的表單負責）。
 * options.shuffleSeed：同一個 seed（通常是會友 id + 當天測驗）重畫時選項順序不變；
 * 不給則每次隨機。
 */
export function renderQuestionFieldsetHtml(question, index, { shuffleSeed } = {}) {
  const { id, type, payload } = question;
  const random = createSeededRandom(shuffleSeed ? `${shuffleSeed}:${id}` : null);
  const legend = `${index + 1}. ${escapeHtml(payload.stem)}`;
  // 圖上區塊（#761）：附圖本身就是作答區，不再另外放一張題目附圖
  const regionsHtml = (type === "single" || type === "multiple") && getOptionRegions(payload)
    ? optionRegionsAnswerHtml(payload, {
      name: type === "multiple" ? `q-${id}[]` : `q-${id}`,
      multiple: type === "multiple",
      order: shouldShuffleOptions(payload) ? shuffleItems((payload.options || []).map((_, optionIndex) => optionIndex), random) : null
    })
    : "";
  const body = regionsHtml || (() => {
    switch (type) {
      case "truefalse":
        return `<div class="daily-quiz-options daily-quiz-options--truefalse">
          <label><input type="radio" name="q-${escapeHtml(id)}" value="true"><span>對</span></label>
          <label><input type="radio" name="q-${escapeHtml(id)}" value="false"><span>錯</span></label>
        </div>`;
      case "single":
        return renderOptionsList(id, payload.options, false, random, shouldShuffleOptions(payload), getOptionImages(payload));
      case "multiple":
        return renderOptionsList(id, payload.options, true, random, shouldShuffleOptions(payload), getOptionImages(payload));
      case "matching": {
        // 連線用的 SVG 不寫死在樣板裡，改由 bindQuestionFieldset 用
        // document.createElementNS 動態插入（跟 exam.js 連連看同一招）——
        // 設計系統的 icon-audit 測試會擋下 Lucide 註冊表以外的行內 SVG。
        // 左欄用 CSS flex-direction: row-reverse 把連線點翻到右側（貼著中間
        // 欄間），跟大測驗連連看（.exam-match-col--left .exam-match-node）同一
        // 招——這樣連線點永遠在兩欄的內側，線不會畫過自己這顆按鈕的文字上面。
        const columns = arrangeMatchingColumns(payload.left, payload.right, random);
        const manyToOne = isManyToOneMatching(payload);
        return `${manyToOne ? '<p class="daily-quiz-match-hint">右邊的答案可以重複連。</p>' : ""}<div class="daily-quiz-matching" data-matching-root${manyToOne ? " data-matching-many-to-one" : ""}>
          <div class="daily-quiz-matching-col" data-side="left">
            ${columns.left.map(item => `<button type="button" class="daily-quiz-match-item" data-left-id="${escapeHtml(item.id)}"><span class="daily-quiz-match-dot" aria-hidden="true"></span><span class="daily-quiz-match-item__label">${escapeHtml(item.text)}</span></button>`).join("")}
          </div>
          <div class="daily-quiz-matching-col" data-side="right">
            ${columns.right.map(item => `<button type="button" class="daily-quiz-match-item" data-right-id="${escapeHtml(item.id)}"><span class="daily-quiz-match-dot" aria-hidden="true"></span><span class="daily-quiz-match-item__label">${escapeHtml(item.text)}</span></button>`).join("")}
          </div>
        </div>`;
      }
      case "ordering": {
        const pool = arrangeOrderingItems(payload.items, random)
          .map((item, poolIndex) => ({ id: item.id, text: item.text, poolIndex }));
        return `<div class="daily-quiz-ordering" data-ordering-root>
          <p class="exam-order-hint">把下方項目拖進「作答區」，並在作答區內拖動調整順序（點一下也可加入）。</p>
          <div class="exam-order-answer" data-order-answer>${orderZoneHtml([], ORDER_EMPTY_ANSWER)}</div>
          <p class="exam-order-sub">待排序項目</p>
          <div class="exam-order-pool" data-order-pool>${orderZoneHtml(pool.map(item => orderChipHtml(item)), ORDER_EMPTY_POOL)}</div>
        </div>`;
      }
      case "fill":
      {
        // 填空（#762）：不提供選項，會友自己輸入；Enter 不送出（由表單的送出鈕負責）
        // 正解是數字的題目只能打數字（#764），單位接在作答框後面
        const numericOnly = payload.numericOnly === true;
        const unit = fillUnit(payload);
        const label = unit ? `輸入你的答案，單位是${unit}` : "輸入你的答案";
        return `<div class="daily-quiz-fill">
          <div class="daily-quiz-fill__row">
            <input type="text" class="form-control daily-quiz-fill__input" data-fill-input${numericOnly ? ' data-fill-numeric inputmode="numeric" pattern="[0-9]*"' : ""} name="q-${escapeHtml(id)}" maxlength="${FILL_MAX_LENGTH}" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" placeholder="${numericOnly ? "輸入數字" : "輸入你的答案"}" aria-label="${escapeHtml(label)}">${unit ? `<span class="daily-quiz-fill__unit" aria-hidden="true">${escapeHtml(unit)}</span>` : ""}
          </div>${numericOnly ? `
          <p class="daily-quiz-fill__hint">只能輸入數字</p>` : ""}
        </div>`;
      }
      case "menu":
        // 項目順序打亂，免得出題者把正解寫在前面就被看出來
        return `<div class="daily-quiz-menu" data-menu-root>
          ${shuffleItems(payload.items, random).map(menuItemHtml).join("")}
          <p class="daily-quiz-menu__summary" data-menu-summary>${menuSummaryText({})}</p>
        </div>`;
      default:
        return "";
    }
  })();

  return `<fieldset class="daily-quiz-question" data-question-id="${escapeHtml(id)}" data-question-type="${escapeHtml(type)}">
    <legend>${legend}</legend>
    ${regionsHtml ? "" : questionImageHtml(payload)}
    ${body}
  </fieldset>`;
}

/** 從已經渲染好的 fieldset 讀出目前的作答狀態（不觸發事件，單純讀 DOM）。 */
export function readResponseFromFieldset(fieldsetEl, type) {
  if (!fieldsetEl) return null;
  switch (type) {
    case "truefalse": {
      const checked = fieldsetEl.querySelector("input[type=radio]:checked");
      return checked ? checked.value === "true" : null;
    }
    case "single": {
      const checked = fieldsetEl.querySelector("input[type=radio]:checked");
      return checked ? Number(checked.value) : null;
    }
    case "multiple": {
      const checked = Array.from(fieldsetEl.querySelectorAll("input[type=checkbox]:checked"));
      return checked.map(input => Number(input.value));
    }
    case "matching": {
      const pairs = {};
      fieldsetEl.querySelectorAll("[data-left-id]").forEach(button => {
        const rightId = button.getAttribute("data-paired-with");
        if (rightId) pairs[button.getAttribute("data-left-id")] = rightId;
      });
      return pairs;
    }
    case "ordering": {
      return Array.from(fieldsetEl.querySelectorAll("[data-order-answer] [data-item-id]")).map(chip => chip.getAttribute("data-item-id"));
    }
    case "fill": {
      const value = fieldsetEl.querySelector("[data-fill-input]")?.value ?? "";
      return value.trim() ? value.trim() : null;
    }
    case "menu": {
      const quantities = {};
      fieldsetEl.querySelectorAll("[data-menu-item-id]").forEach(row => {
        quantities[row.getAttribute("data-menu-item-id")] = Number(row.getAttribute("data-qty"));
      });
      return menuQuantities(quantities);
    }
    default:
      return null;
  }
}

/**
 * 綁定一題的互動事件；每次作答狀態變動都呼叫 onChange(response)。
 * 回傳一個 unbind 函式（目前元素會整份重繪，通常不需要主動呼叫，保留給呼叫端需要時用）。
 */
export function bindQuestionFieldset(fieldsetEl, type, onChange) {
  if (!fieldsetEl || typeof onChange !== "function") return () => {};

  const emit = () => onChange(readResponseFromFieldset(fieldsetEl, type));

  if (type === "truefalse" || type === "single" || type === "multiple") {
    fieldsetEl.addEventListener("change", emit);
    return () => fieldsetEl.removeEventListener("change", emit);
  }

  if (type === "fill") {
    const input = fieldsetEl.querySelector("[data-fill-input]");
    if (!input) return () => {};
    // 手機鍵盤按 Enter 只收起鍵盤，不直接送出（避免還沒確認就交卷）
    const onKeydown = event => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      }
    };
    // 只能打數字（#764）：輸入法組字中先不動，組完（compositionend）再濾掉數字以外的字
    const numeric = input.hasAttribute("data-fill-numeric");
    const onInput = event => {
      if (numeric && !event?.isComposing) {
        const clean = sanitizeFillNumericInput(input.value);
        if (clean !== input.value) input.value = clean;
      }
      emit();
    };
    const onCompositionEnd = () => onInput();
    input.addEventListener("input", onInput);
    input.addEventListener("compositionend", onCompositionEnd);
    input.addEventListener("keydown", onKeydown);
    return () => {
      input.removeEventListener("input", onInput);
      input.removeEventListener("compositionend", onCompositionEnd);
      input.removeEventListener("keydown", onKeydown);
    };
  }

  if (type === "matching") {
    let selectedLeft = null;
    const matchingRoot = fieldsetEl.querySelector("[data-matching-root]");
    const manyToOne = !!matchingRoot?.hasAttribute("data-matching-many-to-one");
    const rightButtonOf = rightId => Array.from(fieldsetEl.querySelectorAll("[data-right-id]"))
      .find(button => button.getAttribute("data-right-id") === rightId);
    const SVG_NS = "http://www.w3.org/2000/svg";
    const drawLines = () => {
      if (!matchingRoot) return;
      let svg = matchingRoot.querySelector(".daily-quiz-match-lines");
      if (!svg) {
        svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("class", "daily-quiz-match-lines");
        svg.setAttribute("aria-hidden", "true");
        matchingRoot.insertBefore(svg, matchingRoot.firstChild);
      }
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      const rootRect = matchingRoot.getBoundingClientRect();
      fieldsetEl.querySelectorAll("[data-left-id][data-paired-with]").forEach(leftButton => {
        const rightId = leftButton.getAttribute("data-paired-with");
        const rightButton = Array.from(fieldsetEl.querySelectorAll("[data-right-id]"))
          .find(button => button.getAttribute("data-right-id") === rightId);
        if (!rightButton) return;
        const leftRect = leftButton.querySelector(".daily-quiz-match-dot")?.getBoundingClientRect() || leftButton.getBoundingClientRect();
        const rightRect = rightButton.querySelector(".daily-quiz-match-dot")?.getBoundingClientRect() || rightButton.getBoundingClientRect();
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("x1", String(leftRect.left + leftRect.width / 2 - rootRect.left));
        line.setAttribute("y1", String(leftRect.top + leftRect.height / 2 - rootRect.top));
        line.setAttribute("x2", String(rightRect.left + rightRect.width / 2 - rootRect.left));
        line.setAttribute("y2", String(rightRect.top + rightRect.height / 2 - rootRect.top));
        line.setAttribute("class", "daily-quiz-match-line");
        svg.appendChild(line);
      });
    };
    const onClick = event => {
      const leftButton = event.target.closest("[data-left-id]");
      const rightButton = event.target.closest("[data-right-id]");
      if (leftButton) {
        if (leftButton.hasAttribute("data-paired-with")) {
          const rightId = leftButton.getAttribute("data-paired-with");
          leftButton.removeAttribute("data-paired-with");
          leftButton.classList.remove("is-paired");
          // 多對一：這個右邊點還有別條線就維持 is-paired
          const stillPaired = Array.from(fieldsetEl.querySelectorAll("[data-left-id][data-paired-with]"))
            .some(button => button.getAttribute("data-paired-with") === rightId);
          if (!stillPaired) rightButtonOf(rightId)?.classList.remove("is-paired");
          selectedLeft = null;
          emit();
          drawLines();
          return;
        }
        fieldsetEl.querySelectorAll("[data-left-id]").forEach(button => button.classList.remove("is-selected"));
        selectedLeft = leftButton;
        leftButton.classList.add("is-selected");
        return;
      }
      if (rightButton && selectedLeft) {
        const rightId = rightButton.getAttribute("data-right-id");
        // 一對一：連新的就拆掉這個右邊點原本的線；多對一（#588）保留
        if (!manyToOne) {
          Array.from(fieldsetEl.querySelectorAll("[data-paired-with]"))
            .filter(button => button.getAttribute("data-paired-with") === rightId)
            .forEach(button => {
              button.removeAttribute("data-paired-with");
              button.classList.remove("is-paired");
            });
        }
        selectedLeft.setAttribute("data-paired-with", rightId);
        selectedLeft.classList.remove("is-selected");
        selectedLeft.classList.add("is-paired");
        rightButton.classList.add("is-paired");
        selectedLeft = null;
        emit();
        drawLines();
      }
    };
    fieldsetEl.addEventListener("click", onClick);
    window.addEventListener("resize", drawLines);
    drawLines();
    return () => {
      fieldsetEl.removeEventListener("click", onClick);
      window.removeEventListener("resize", drawLines);
    };
  }

  if (type === "menu") {
    const onClick = event => {
      const button = event.target.closest("[data-menu-inc], [data-menu-dec]");
      const row = button?.closest("[data-menu-item-id]");
      if (!row) return;
      const current = Number(row.getAttribute("data-qty")) || 0;
      const next = Math.min(MENU_MAX_QUANTITY, Math.max(0, current + (button.hasAttribute("data-menu-inc") ? 1 : -1)));
      row.setAttribute("data-qty", String(next));
      row.querySelector("[data-menu-qty]").textContent = String(next);
      row.querySelector("[data-menu-inc]").disabled = next >= MENU_MAX_QUANTITY;
      const response = readResponseFromFieldset(fieldsetEl, type);
      const summary = fieldsetEl.querySelector("[data-menu-summary]");
      if (summary) summary.textContent = menuSummaryText(response);
      onChange(response);
    };
    fieldsetEl.addEventListener("click", onClick);
    return () => fieldsetEl.removeEventListener("click", onClick);
  }

  if (type === "ordering") {
    const root = fieldsetEl.querySelector("[data-ordering-root]");
    const answerZone = root?.querySelector("[data-order-answer]");
    const poolZone = root?.querySelector("[data-order-pool]");
    if (!root || !answerZone || !poolZone) return () => {};

    const items = new Map(Array.from(poolZone.querySelectorAll("[data-item-id]")).map(chip => {
      const id = chip.getAttribute("data-item-id");
      return [id, {
        id,
        text: chip.querySelector(".exam-order-chip__text")?.textContent ?? "",
        poolIndex: Number(chip.getAttribute("data-pool-index"))
      }];
    }));
    const placed = [];
    const repaint = () => {
      answerZone.innerHTML = orderZoneHtml(placed.map((id, k) => orderChipHtml(items.get(id), k)), ORDER_EMPTY_ANSWER);
      const pool = [...items.values()].filter(item => !placed.includes(item.id)).sort((a, b) => a.poolIndex - b.poolIndex);
      poolZone.innerHTML = orderZoneHtml(pool.map(item => orderChipHtml(item)), ORDER_EMPTY_POOL);
      emit();
    };

    let drag = null;
    const zoneAt = (x, y) => document.elementFromPoint?.(x, y)?.closest("[data-order-answer], [data-order-pool]") || null;
    const indexAt = (zone, y, skipId) => {
      const chips = Array.from(zone.querySelectorAll("[data-item-id]")).filter(chip => chip.getAttribute("data-item-id") !== skipId);
      const index = chips.findIndex(chip => {
        const rect = chip.getBoundingClientRect();
        return y < rect.top + rect.height / 2;
      });
      return index === -1 ? chips.length : index;
    };
    const onPointerDown = event => {
      const chip = event.target.closest("[data-item-id]");
      if (!chip || event.target.closest(".exam-chip-remove")) return;
      event.preventDefault();
      const rect = chip.getBoundingClientRect();
      drag = {
        chip, id: chip.getAttribute("data-item-id"), fromPool: !!chip.closest("[data-order-pool]"),
        startX: event.clientX, startY: event.clientY, dx: event.clientX - rect.left, dy: event.clientY - rect.top,
        width: rect.width, moved: false, ghost: null
      };
      try { chip.setPointerCapture(event.pointerId); } catch (_) {}
    };
    const onPointerMove = event => {
      if (!drag) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 6) return;
      if (!drag.moved) {
        drag.moved = true;
        const ghost = drag.chip.cloneNode(true);
        ghost.removeAttribute("data-item-id");
        ghost.classList.add("is-ghost");
        ghost.style.width = `${drag.width}px`;
        document.body.appendChild(ghost);
        drag.ghost = ghost;
        drag.chip.classList.add("is-placeholder");
      }
      drag.ghost.style.left = `${event.clientX - drag.dx}px`;
      drag.ghost.style.top = `${event.clientY - drag.dy}px`;
    };
    const onPointerEnd = event => {
      if (!drag) return;
      const { id, fromPool, moved, ghost } = drag;
      drag = null;
      ghost?.remove();
      const current = placed.indexOf(id);
      if (!moved) {
        if (!fromPool) return;
        placed.push(id);
      } else {
        const zone = zoneAt(event.clientX, event.clientY);
        if (zone === answerZone) {
          const index = indexAt(zone, event.clientY, id);
          if (current !== -1) placed.splice(current, 1);
          placed.splice(index, 0, id);
        } else if (zone === poolZone && current !== -1) {
          placed.splice(current, 1);
        }
      }
      repaint();
    };
    const onClick = event => {
      const removeButton = event.target.closest(".exam-chip-remove");
      if (!removeButton) return;
      const index = placed.indexOf(removeButton.closest("[data-item-id]")?.getAttribute("data-item-id"));
      if (index === -1) return;
      placed.splice(index, 1);
      repaint();
    };
    root.addEventListener("pointerdown", onPointerDown);
    root.addEventListener("pointermove", onPointerMove);
    root.addEventListener("pointerup", onPointerEnd);
    root.addEventListener("pointercancel", onPointerEnd);
    root.addEventListener("click", onClick);
    return () => {
      drag?.ghost?.remove();
      drag = null;
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("pointermove", onPointerMove);
      root.removeEventListener("pointerup", onPointerEnd);
      root.removeEventListener("pointercancel", onPointerEnd);
      root.removeEventListener("click", onClick);
    };
  }

  return () => {};
}
