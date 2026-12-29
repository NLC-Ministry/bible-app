// js/modules/exam-scores.mjs — 大測驗統計頁「成績」區塊（#794）的範圍與名單篩選（純函式，不碰畫面）。
//
// 彙總表把空值寫成下面三個標籤（exam_get_stats 的 COALESCE(NULLIF(x,''), …)），名單則是 null 或空字串，
// 比對前先把名單的空值換成同一個標籤。

export const NO_REGION = "（未分區）";
export const NO_ZONE = "（未分牧區）";
export const NO_GROUP = "（未分組）";

export const EXAM_SCORE_TABS = [
  { id: "region", label: "大區" },
  { id: "zone", label: "牧區" },
  { id: "group", label: "小組" },
  { id: "roster", label: "名單" }
];
export const EXAM_ROSTER_PAGE = 50;

export const newExamStatsView = (paperId) => ({
  paperId, tab: "region", scope: null, query: "", limit: EXAM_ROSTER_PAGE
});

// 彙總表的一列 → 名單範圍。小組的彙總沒有帶大區，只能用「牧區＋小組」認。
export function scopeFromRow(level, row) {
  if (level === "region") return { level, region: row.name };
  if (level === "zone") return { level, region: row.region, zone: row.name };
  return { level: "group", zone: row.zone, group: row.name };
}

export const scopeLabel = (scope) => [scope.region, scope.zone, scope.group].filter(Boolean).join(" › ");

export function filterRoster(roster, scope, query) {
  const q = String(query || "").trim().toLowerCase();
  return (roster || []).filter((r) => {
    if (scope?.region && (r.greatRegion || NO_REGION) !== scope.region) return false;
    if (scope?.zone && (r.pastoralZone || NO_ZONE) !== scope.zone) return false;
    if (scope?.group && (r.smallGroup || NO_GROUP) !== scope.group) return false;
    return !q || String(r.name || "").toLowerCase().includes(q);
  });
}

// 同一個「牧區＋小組」在小組表有幾列（不同大區有同名牧區時會超過 1；名單只能一起列出）
export const sameGroupRowCount = (byGroup, scope) => (scope?.level === "group"
  ? (byGroup || []).filter((r) => r.zone === scope.zone && r.name === scope.group).length
  : 0);

// 注音還在選字（框裡還有ㄅㄆㄇ、聲調）就先不篩，選完字由 compositionend 補一次（同 bible.js #714）
const ZHUYIN_COMPOSING_PATTERN = /[\u3100-\u312F\u31A0-\u31BF\u02C7\u02CA\u02CB\u02D9]/;
export const isZhuyinComposing = (e) => e.isComposing === true && ZHUYIN_COMPOSING_PATTERN.test(e.target.value);
