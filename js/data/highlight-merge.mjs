// 螢光筆雲端合併（#779 從 db.js 抽出）：伺服器資料補齊本機沒有的（換裝置／清資料的情況），
// 本機既有的 key 維持不變——避免一筆剛按完、還沒同步成功的螢光筆被稍慢抵達的舊伺服器回應蓋掉。
// editedKeys：這次讀取送出之後本機動過的 key。回應是動之前的狀態，整筆跳過；
// 不跳過的話，剛清除的標註會被舊回應加回來。
export const HIGHLIGHTS_MERGED_EVENT = "app:highlightsMerged";

export const highlightKey = (book, chapter, verse) => `${book}_${chapter}_${verse}`;

export function mergeServerHighlights({ rows, highlights, timestamps, editedKeys = new Set() }) {
  const merged = {};
  const mergedTimestamps = {};
  rows.forEach(row => {
    const key = highlightKey(row.book, row.chapter, row.verse);
    if (editedKeys.has(key)) return;
    merged[key] = row.color;
    mergedTimestamps[key] = row.updated_at;
  });
  return {
    highlights: { ...merged, ...highlights },
    timestamps: { ...mergedTimestamps, ...timestamps }
  };
}

// 閱讀器已經畫好的經文就地補上標註：不重畫、不動捲動位置與朗讀。
export function paintVerseHighlights(container, { bookName, chapter, highlights }) {
  container.querySelectorAll(".bible-verse[data-verse]").forEach(verse => {
    const color = highlights[highlightKey(bookName, chapter, verse.dataset.verse)] || "";
    if ((verse.getAttribute("data-highlight") || "") === color) return;
    if (color) {
      verse.style.setProperty("--verse-highlight-color", color);
      verse.setAttribute("data-highlight", color);
    } else {
      verse.style.removeProperty("--verse-highlight-color");
      verse.removeAttribute("data-highlight");
    }
  });
}
