// 後台「簡答指派」清單的勾選規則（#811）。
// rows 是 exam_list_gradable_attempts 的回傳；blankGraded＝簡答全部未作答、已完成計分，不用指派給人批改。

/** 可以指派的列。 */
export const isAssignable = (row) => !row?.blankGraded;

/** 清單第 start～end 列（從 1 起算，對應畫面左欄「#」）：位置照整份清單算，不用指派的略過不選。 */
export function assignRange(rows, start, end) {
  const inRange = (rows || []).slice(start - 1, end);
  const picked = inRange.filter(isAssignable);
  return { ids: new Set(picked.map((row) => row.attemptId)), skipped: inRange.length - picked.length };
}
