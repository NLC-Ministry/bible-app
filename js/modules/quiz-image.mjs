// 題目附圖（#449）：payload.image = { src, alt }，顯示在題幹下方，點一下全螢幕放大。
// 不是新題型——任何題型的 payload 都可以帶；目前只有雲柱測驗會用到。
// 選項圖片（#709）：單選／多選的 payload.optionImages = [{ src } | null, …]，和 options 一樣長；
// options 仍是文字（給檢討、統計、正解文字用，舊版 App 也照樣能顯示）。
// 圖上區塊（#761）：payload.optionRegions，會友直接點題目附圖上的物件作答（見 getOptionRegions）。
// 圖片來源只接受兩種：站內 assets/ 底下的靜態檔，或後台上傳到本站 Supabase 公開 bucket
// quiz-images 的檔案（#585，檔名是隨機 UUID）。題目內容是管理員寫的，但仍不讓它變成
// 任意外部網址或 javascript: 連結。

const SAFE_IMAGE_SRC = /^assets\/[A-Za-z0-9_\-/]+\.(?:webp|png|jpe?g)$/;
export const QUIZ_IMAGES_BUCKET = "quiz-images";
const UPLOADED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:webp|png|jpe?g)$/;

// 本站 Supabase 的網址（config.js 的 SUPABASE_CONFIG.url）；沒有設定就不接受上傳的圖。
function supabaseOrigin() {
  const raw = globalThis.SUPABASE_CONFIG?.url;
  if (typeof raw !== "string" || !raw) return "";
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.origin : "";
  } catch (_) {
    return "";
  }
}

function uploadedPrefix() {
  const origin = supabaseOrigin();
  return origin ? `${origin}/storage/v1/object/public/${QUIZ_IMAGES_BUCKET}/` : "";
}

/** 上傳後拿到的檔名（<uuid>.webp）→ 公開網址；檔名不對或沒有設定回傳空字串。 */
export function quizImagePublicUrl(name) {
  const prefix = uploadedPrefix();
  return prefix && UPLOADED_NAME.test(String(name || "")) ? `${prefix}${name}` : "";
}

export function isUploadedQuizImageSrc(src) {
  const prefix = uploadedPrefix();
  return !!prefix && typeof src === "string" && src.startsWith(prefix) && UPLOADED_NAME.test(src.slice(prefix.length));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;"
  }[character]));
}

// 圖片物件的 src 合法就回傳去掉空白的 src，否則空字串。
function safeImageSrc(image) {
  if (!image || typeof image !== "object") return "";
  const src = typeof image.src === "string" ? image.src.trim() : "";
  return (SAFE_IMAGE_SRC.test(src) && !src.includes("..")) || isUploadedQuizImageSrc(src) ? src : "";
}

/** payload.image 合法就回傳 { src, alt }，否則 null。 */
export function getQuestionImage(payload) {
  const image = payload && typeof payload === "object" ? payload.image : null;
  const src = safeImageSrc(image);
  if (!src) return null;
  const alt = typeof image.alt === "string" && image.alt.trim() ? image.alt.trim() : "題目附圖";
  return { src, alt };
}

/**
 * payload.optionImages → 和 options 一樣長的陣列，每格是 { src } 或 null（沒有圖／網址不合法）。
 * 沒有任何一個選項有合法的圖就回傳 null，呼叫端照純文字選項顯示。
 */
export function getOptionImages(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.optionImages)) return null;
  const options = Array.isArray(payload.options) ? payload.options : [];
  const images = options.map((_, index) => {
    const src = safeImageSrc(payload.optionImages[index]);
    return src ? { src } : null;
  });
  return images.some(Boolean) ? images : null;
}

// 圖上區塊（#761）：單選／多選的 payload.optionRegions = [{ x, y, w, h } | null, …]，和 options
// 一樣長；座標是相對題目附圖寬高的 0–1 比例，所以圖怎麼縮放都對得上。每個選項都有合法區塊
// （而且題目有合法附圖）才算圖上點選題，會友直接點圖作答；作答格式和計分完全沿用單選／多選。
const REGION_MIN_SIZE = 0.01;

/** 一個區塊 → 四捨五入到小數 4 位的 { x, y, w, h }；超出圖片、太小、不是數字回傳 null。 */
export function normalizeOptionRegion(region) {
  if (!region || typeof region !== "object") return null;
  const values = ["x", "y", "w", "h"].map(key => Number(region[key]));
  if (!values.every(Number.isFinite)) return null;
  const [x, y, w, h] = values.map(value => Math.round(value * 10000) / 10000);
  if (x < 0 || y < 0 || w < REGION_MIN_SIZE || h < REGION_MIN_SIZE) return null;
  if (x + w > 1.0001 || y + h > 1.0001) return null;
  return { x, y, w, h };
}

/**
 * payload.optionRegions → 和 options 一樣長的區塊陣列；題目沒有合法附圖、或有任何選項
 * 沒有合法區塊，就回傳 null（照一般選項顯示，不會出現點不到的選項）。
 */
export function getOptionRegions(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.optionRegions)) return null;
  if (!getQuestionImage(payload)) return null;
  const options = Array.isArray(payload.options) ? payload.options : [];
  if (options.length < 2) return null;
  const regions = options.map((_, index) => normalizeOptionRegion(payload.optionRegions[index]));
  return regions.every(Boolean) ? regions : null;
}

function regionStyle(region) {
  const pct = value => `${Math.round(value * 1000000) / 10000}%`;
  return `left:${pct(region.x)};top:${pct(region.y)};width:${pct(region.w)};height:${pct(region.h)}`;
}

/**
 * 作答用的圖上區塊（#761）：區塊是蓋在圖上的 <label>，裡面包著隱藏的 radio/checkbox，
 * 所以既有的作答讀取（input:checked）和事件綁定不用改。order：要畫的選項索引順序
 * （影響鍵盤 Tab 順序；位置由區塊座標決定，打亂與否看不出來）。
 */
export function optionRegionsAnswerHtml(payload, { name, multiple, order }) {
  const image = getQuestionImage(payload);
  const regions = getOptionRegions(payload);
  if (!image || !regions) return "";
  const options = payload.options || [];
  const inputType = multiple ? "checkbox" : "radio";
  const indices = Array.isArray(order) && order.length ? order : options.map((_, index) => index);
  return `<div class="quiz-image-regions" data-quiz-image-regions>
    <div class="quiz-image-regions__stage">
      <img src="${escapeHtml(image.src)}" alt="${escapeHtml(image.alt)}" decoding="async" draggable="false">
      ${indices.map((optionIndex, position) => `<label class="quiz-image-region" style="${regionStyle(regions[optionIndex])}">
        <input type="${inputType}" name="${escapeHtml(name)}" value="${optionIndex}" class="quiz-image-region__input" aria-label="圖上第 ${position + 1} 個可選的地方">
        <span class="quiz-image-region__box" aria-hidden="true"></span>
      </label>`).join("")}
    </div>
    <p class="quiz-image-regions__hint">${multiple ? "直接點圖上的物件選取，可以選好幾個；再點一次取消。" : "直接點圖上的物件選取；點別的會換成那一個。"}</p>
    <button type="button" class="quiz-image-regions__zoom" data-quiz-image-open data-quiz-image-src="${escapeHtml(image.src)}" data-quiz-image-alt="${escapeHtml(image.alt)}">放大看圖</button>
  </div>`;
}

/** 檢討／後台用：同一張圖上標出每個區塊，mine／right 是選項索引陣列，labels 是區塊上的字。 */
export function optionRegionsReviewHtml(payload, { mine = [], right = [], labels = null } = {}) {
  const image = getQuestionImage(payload);
  const regions = getOptionRegions(payload);
  if (!image || !regions) return "";
  return `<div class="quiz-image-regions quiz-image-regions--review">
    <div class="quiz-image-regions__stage">
      <img src="${escapeHtml(image.src)}" alt="${escapeHtml(image.alt)}" loading="lazy" decoding="async">
      ${regions.map((region, index) => {
        const cls = [mine.includes(index) ? "is-mine" : "", right.includes(index) ? "is-right" : ""].filter(Boolean).join(" ");
        const label = labels ? labels[index] : "";
        return `<span class="quiz-image-region quiz-image-region--static${cls ? ` ${cls}` : ""}" style="${regionStyle(region)}">${label ? `<span class="quiz-image-region__tag">${escapeHtml(label)}</span>` : ""}</span>`;
      }).join("")}
    </div>
  </div>`;
}

/** 題幹下方的圖片；沒有圖或網址不合法時回傳空字串。 */
export function questionImageHtml(payload) {
  const image = getQuestionImage(payload);
  if (!image) return "";
  return `<figure class="quiz-question-image">
    <button type="button" class="quiz-question-image__open" data-quiz-image-open aria-label="放大圖片">
      <img src="${escapeHtml(image.src)}" alt="${escapeHtml(image.alt)}" loading="lazy" decoding="async">
    </button>
    <figcaption class="quiz-question-image__hint">點圖片可以放大</figcaption>
  </figure>`;
}

// ── 放大檢視 ────────────────────────────────────────────────────────────────
// 每次打開才建立一個新的全螢幕層、關掉就移除；不搬動既有的面板（#420 的教訓）。
// 手機上圖片至少 960px 寬，可以左右滑動看每一格。

function closeViewer(viewer) {
  if (!viewer?.isConnected) return;
  viewer.remove();
  viewer._opener?.focus?.({ preventScroll: true });
}

// fit（#709 選項圖片）：整張縮到螢幕內，不用左右滑動。
export function openQuizImageViewer(src, alt = "", { fit = false } = {}) {
  if (typeof document === "undefined" || !src) return null;
  document.querySelector(".quiz-image-viewer")?.remove();
  const viewer = document.createElement("div");
  viewer.className = fit ? "quiz-image-viewer quiz-image-viewer--fit" : "quiz-image-viewer";
  viewer.setAttribute("role", "dialog");
  viewer.setAttribute("aria-modal", "true");
  viewer.setAttribute("aria-label", alt || "題目附圖");
  viewer.innerHTML = `
    <div class="quiz-image-viewer__bar">
      <span class="quiz-image-viewer__hint">${fit ? "" : "可以左右滑動看每一格"}</span>
      <button type="button" class="quiz-image-viewer__close" data-quiz-image-close>關閉</button>
    </div>
    <div class="quiz-image-viewer__scroll"><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"></div>`;
  viewer._opener = document.activeElement;
  viewer.addEventListener("click", event => {
    if (event.target.closest("[data-quiz-image-close]") || event.target === viewer) closeViewer(viewer);
  });
  viewer.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.stopPropagation(); closeViewer(viewer); }
  });
  document.body.appendChild(viewer);
  viewer.querySelector("[data-quiz-image-close]")?.focus?.({ preventScroll: true });
  return viewer;
}

/** 關掉目前開著的放大檢視（沒有開就不做事）。 */
export function closeQuizImageViewer() {
  if (typeof document !== "undefined") closeViewer(document.querySelector(".quiz-image-viewer"));
}

/** 掛一次全域的點擊委派：任何 [data-quiz-image-open] 被點就放大裡面的圖。重複呼叫無妨。 */
export function installQuizImageViewer() {
  if (typeof document === "undefined" || document.documentElement.dataset.quizImageViewer) return;
  document.documentElement.dataset.quizImageViewer = "true";
  document.addEventListener("click", event => {
    const trigger = event.target.closest?.("[data-quiz-image-open]");
    if (!trigger) return;
    event.preventDefault();
    // 選項圖片的放大鈕（#709）不包著圖，網址放在 data-quiz-image-src
    const img = trigger.querySelector("img");
    const src = trigger.getAttribute("data-quiz-image-src") || img?.getAttribute("src");
    if (src) {
      openQuizImageViewer(src, trigger.getAttribute("data-quiz-image-alt") || img?.getAttribute("alt") || "",
        { fit: trigger.hasAttribute("data-quiz-image-fit") });
    }
  });
}
