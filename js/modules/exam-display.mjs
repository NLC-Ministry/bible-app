// 大測驗題目的顯示設定（#792），存在題目 payload 裡，不影響作答格式和計分：
//   image            題目附圖 { src, alt }，見 quiz-image.mjs
//   fixedOrder       同一大題的題目全都標了才生效：照出題順序，不套用每人不同的亂序（連續情境題用）
//   keepOptionOrder  選項照原順序（選項是 A、B、C 對應圖上標示時用）
const DISPLAY_FIELDS = ["image", "fixedOrder", "keepOptionOrder"];

/** 一個大題的顯示順序（題目 id）。shuffled 是伺服器替這位會友排好的亂序。 */
export function examQuestionOrder(questions, shuffled) {
  const fixed = questions.length > 0 && questions.every((q) => q.payload?.fixedOrder === true);
  if (!fixed && Array.isArray(shuffled) && shuffled.length) return shuffled;
  return questions.slice().sort((a, b) => a.position - b.position).map((q) => q.id);
}

/** 選項的顯示順序（選項索引）。 */
export function examOptionOrder(payload, shuffled) {
  if (payload?.keepOptionOrder !== true && Array.isArray(shuffled)) return shuffled;
  return (payload?.options || []).map((_, index) => index);
}

/** 後台表單沒有這些欄位：重存題目時從原本的 payload 帶過去，才不會洗掉。 */
export function keepExamDisplayFields(payload) {
  return Object.fromEntries(DISPLAY_FIELDS.filter((key) => payload?.[key] !== undefined).map((key) => [key, payload[key]]));
}
