// 自己安排讀經（#801）：所有「新增個人計畫」入口打開的同一個畫面。
//   choose  → 現成範本／讀經小幫手／自己挑書卷（轉到 #473 的表單）
//   helper  → 三題：讀什麼、一天多少時間、一週哪幾天
//   confirm → 名稱（自動帶入、可改）、開始日期、起訖與每天約幾章
// 內容與計算在 js/data/personal-plan-templates.mjs，這裡只負責畫面。
import { PERSONAL_PLAN_NAME_MAX, buildPersonalPlanFields, taipeiTodayISO, uniquePersonalPlanName } from "../data/personal-plans.mjs";
import {
  HELPER_RANGES,
  HELPER_TIME_OPTIONS,
  PERSONAL_PLAN_TEMPLATES,
  WEEKEND,
  booksOf,
  coverForBooks,
  describeReadingWeekdays,
  helperDraft,
  resolvePlanDraft,
  templateDraft
} from "../data/personal-plan-templates.mjs";
import { bookOptions, escapeText, openPersonalPlanDialog } from "./personal-plan-dialog.mjs";

const DIALOG_ID = "personal-plan-start-dialog";
const WEEKDAYS = [[1, "週一"], [2, "週二"], [3, "週三"], [4, "週四"], [5, "週五"], [6, "週六"], [0, "週日"]];

const icon = name => `<span class="nlc-icon nlc-icon--sm" data-icon="${name}" aria-hidden="true"></span>`;

function radio(name, value, label, checked) {
  return `
    <label class="personal-plan-start__option">
      <input type="radio" name="${name}" value="${escapeText(value)}" ${checked ? "checked" : ""}>
      <span>${escapeText(label)}</span>
    </label>`;
}

function header(title, { back = false } = {}) {
  return `
    <div class="personal-plan-start__header">
      ${back ? `<button type="button" class="icon-button icon-button--subtle" data-start-back aria-label="上一步">${icon("chevronLeft")}</button>` : ""}
      <h3 id="personal-plan-start-title" class="personal-plan-dialog__title" tabindex="-1">${title}</h3>
      <button type="button" class="icon-button icon-button--subtle personal-plan-start__close" data-start-close aria-label="關閉">${icon("close")}</button>
    </div>`;
}

function chooseMarkup(bibleBooks, today) {
  const templates = PERSONAL_PLAN_TEMPLATES.map(template => {
    const info = resolvePlanDraft(templateDraft(template, bibleBooks), today, bibleBooks);
    return `
      <button type="button" class="personal-plan-start__template" data-start-template="${template.id}">
        <span class="plan-cover-art plan-cover-art--${template.id}"><strong>${template.title}</strong></span>
        <span>${template.durationText || `${template.days} 天`}・共 ${info.totalChapters} 章</span>
        <span>${template.note ? `${template.note}，` : ""}每天約 ${info.chaptersPerDay} 章</span>
      </button>`;
  }).join("");
  return `
    ${header("自己安排讀經")}
    <p class="personal-plan-dialog__intro">教會計畫之外想多讀一點，或空檔時讀。只有你自己看得到，不列入排行榜、團隊與教會統計；打卡也和教會計畫分開記錄。</p>
    <p class="personal-plan-start__label">照自己的步調</p>
    <div class="personal-plan-start__grid">
      <button type="button" class="personal-plan-start__card" data-start-helper>
        <strong>讀經小幫手</strong>
        <span>三題幫你排好</span>
      </button>
      <button type="button" class="personal-plan-start__card" data-start-manual>
        <strong>自己挑書卷</strong>
        <span>自訂日期和書卷</span>
      </button>
    </div>
    <p class="personal-plan-start__label">現成範本</p>
    <div class="personal-plan-start__grid personal-plan-start__grid--templates">${templates}</div>`;
}

function helperMarkup(helper, bibleBooks) {
  const selected = new Set(helper.books);
  return `
    ${header("讀經小幫手", { back: true })}
    <fieldset class="personal-plan-dialog__fieldset">
      <legend>1. 想讀什麼？</legend>
      <div class="personal-plan-start__options">
        ${HELPER_RANGES.map(range => radio("start-range", range.id, range.title, helper.range === range.id)).join("")}
        ${radio("start-range", "custom", "自己挑書卷", helper.range === "custom")}
      </div>
      <div data-start-books ${helper.range === "custom" ? "" : "hidden"}>
        <p class="personal-plan-dialog__section-label">舊約</p>
        <div class="admin-book-grid">${bookOptions(bibleBooks, "old", selected)}</div>
        <p class="personal-plan-dialog__section-label">新約</p>
        <div class="admin-book-grid">${bookOptions(bibleBooks, "new", selected)}</div>
      </div>
    </fieldset>
    <fieldset class="personal-plan-dialog__fieldset">
      <legend>2. 一天有多少時間？</legend>
      <div class="personal-plan-start__options">
        ${HELPER_TIME_OPTIONS.map(option => radio("start-time", option.chaptersPerDay, option.label, helper.chaptersPerDay === option.chaptersPerDay)).join("")}
      </div>
    </fieldset>
    <fieldset class="personal-plan-dialog__fieldset">
      <legend>3. 一週讀哪幾天？</legend>
      <div class="personal-plan-start__options">
        ${radio("start-week", "daily", "每天", helper.week === "daily")}
        ${radio("start-week", "weekdays", "週一到週五", helper.week === "weekdays")}
        ${radio("start-week", "custom", "自己選", helper.week === "custom")}
      </div>
      <div class="personal-plan-start__options" data-start-weekdays ${helper.week === "custom" ? "" : "hidden"}>
        ${WEEKDAYS.map(([day, label]) => `
          <label class="personal-plan-start__option">
            <input type="checkbox" class="personal-plan-start-weekday" value="${day}" ${helper.weekdays.includes(day) ? "checked" : ""}>
            <span>${label}</span>
          </label>`).join("")}
      </div>
    </fieldset>
    <p class="personal-plan-dialog__error" data-start-error role="alert" hidden></p>
    <div class="personal-plan-dialog__actions">
      <button type="submit" class="primary-btn">看看安排</button>
    </div>`;
}

function confirmMarkup(draft, startDate, today, bibleBooks) {
  const cover = coverForBooks(draft.books, bibleBooks);
  return `
    ${header("確認你的計畫", { back: true })}
    <div class="plan-cover-art plan-cover-art--${cover} personal-plan-start__cover"></div>
    <label class="personal-plan-dialog__field">
      <span>計畫名稱</span>
      <input type="text" id="personal-plan-start-name" class="form-control" maxlength="${PERSONAL_PLAN_NAME_MAX}" autocomplete="off" value="${escapeText(draft.name)}">
    </label>
    <label class="personal-plan-dialog__field">
      <span>開始日期</span>
      <input type="date" id="personal-plan-start-date" class="form-control" min="${today}" value="${escapeText(startDate)}">
    </label>
    <dl class="personal-plan-start__preview" data-start-preview aria-live="polite"></dl>
    <p class="personal-plan-dialog__error" data-start-error role="alert" hidden></p>
    <div class="personal-plan-dialog__actions">
      <button type="submit" class="primary-btn">建立計畫</button>
    </div>`;
}

// 回傳 Promise：欄位（給 db.createPersonalPlan），取消則是 null。跟 openPersonalPlanDialog 一樣。
// takenNames：不能用的名稱；自動帶入的名稱撞名就加「（2）」，自己改成同名則留在原地說明（#802）。
export function openPersonalPlanStartDialog({ takenNames = [], bibleBooks = globalThis.BIBLE_BOOKS || [] } = {}) {
  return new Promise(resolve => {
    document.getElementById(DIALOG_ID)?.remove();
    let today = taipeiTodayISO();
    const returnFocus = document.activeElement;
    const overlay = document.createElement("div");
    overlay.id = DIALOG_ID;
    overlay.className = "modal-overlay personal-plan-dialog";
    overlay.innerHTML = `<form class="personal-plan-dialog__panel" role="dialog" aria-modal="true" aria-labelledby="personal-plan-start-title" novalidate></form>`;
    document.body.appendChild(overlay);
    const form = overlay.querySelector("form");
    const $ = selector => form.querySelector(selector);

    let step = "choose";
    let confirmFrom = "choose";
    let draft = null;
    let startDate = today;
    let picked = null; // 從確認頁退回來時，回到剛選的那份範本（#804：封面讓清單變長）
    // 三題都先帶預設答案，直接按「看看安排」也能用；退回來時保留選過的答案。
    const helper = { range: "gospels", books: [], chaptersPerDay: 3, week: "daily", weekdays: [1, 2, 3, 4, 5] };

    const showError = message => {
      const error = $("[data-start-error]");
      if (!error) return;
      error.textContent = message;
      error.hidden = !message;
    };

    const autoNamed = value => ({ ...value, name: uniquePersonalPlanName(value.name, takenNames) });

    const show = next => {
      step = next;
      if (step === "choose") form.innerHTML = chooseMarkup(bibleBooks, today);
      else if (step === "helper") form.innerHTML = helperMarkup(helper, bibleBooks);
      else form.innerHTML = confirmMarkup(draft, startDate, today, bibleBooks);
      if (step === "confirm") renderPreview();
      if (typeof globalThis.hydrateIcons === "function") globalThis.hydrateIcons(form);
      form.scrollTop = 0;
      $("#personal-plan-start-title").focus();
    };

    const resolveDraft = () => {
      today = taipeiTodayISO(); // 畫面可能開著跨過午夜
      $("#personal-plan-start-date").min = today;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return { ok: false, message: "請選擇開始日期。" };
      if (startDate < today) return { ok: false, message: "開始日期不能早於今天。" };
      return resolvePlanDraft(draft, startDate, bibleBooks);
    };

    const renderPreview = () => {
      const plan = resolveDraft();
      showError(plan.ok ? "" : plan.message);
      $("[data-start-preview]").innerHTML = plan.ok ? `
        <div><dt>期間</dt><dd>${plan.startDate} ～ ${plan.endDate}</dd></div>
        <div><dt>讀經日</dt><dd>${describeReadingWeekdays(draft.restWeekdays)}，共 ${plan.readingDays} 天</dd></div>
        <div><dt>章數</dt><dd>共 ${plan.totalChapters} 章，每天約 ${plan.chaptersPerDay} 章</dd></div>` : "";
    };

    const readHelper = () => {
      helper.range = $('[name="start-range"]:checked').value;
      helper.books = [...form.querySelectorAll(".personal-plan-book:checked")].map(input => input.value);
      helper.chaptersPerDay = Number($('[name="start-time"]:checked').value);
      helper.week = $('[name="start-week"]:checked').value;
      helper.weekdays = [...form.querySelectorAll(".personal-plan-start-weekday:checked")].map(input => Number(input.value));
    };

    const helperResult = () => {
      const range = HELPER_RANGES.find(item => item.id === helper.range);
      const restWeekdays = helper.week === "daily" ? []
        : helper.week === "weekdays" ? WEEKEND
        : WEEKDAYS.map(([day]) => day).filter(day => !helper.weekdays.includes(day));
      return helperDraft({
        title: range?.title,
        books: range ? booksOf(range, bibleBooks) : helper.books,
        chaptersPerDay: helper.chaptersPerDay,
        restWeekdays
      });
    };

    let settled = false;
    const close = (value, { restoreFocus = true } = {}) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKeydown);
      overlay.remove();
      if (restoreFocus && returnFocus && returnFocus.isConnected && typeof returnFocus.focus === "function") returnFocus.focus();
      resolve(value);
    };
    const onKeydown = event => {
      if (event.key === "Escape") close(null);
    };
    document.addEventListener("keydown", onKeydown);

    overlay.addEventListener("click", event => {
      if (event.target === overlay || event.target.closest("[data-start-close]")) return close(null);
      if (event.target.closest("[data-start-manual]")) return close(openPersonalPlanDialog({ takenNames, bibleBooks }), { restoreFocus: false });
      if (event.target.closest("[data-start-helper]")) return show("helper");
      if (event.target.closest("[data-start-back]")) {
        if (step === "helper") readHelper();
        const returnToTemplate = step === "confirm" && confirmFrom === "choose";
        show(step === "confirm" ? confirmFrom : "choose");
        if (returnToTemplate) {
          form.scrollTop = picked.scrollTop;
          $(`[data-start-template="${picked.id}"]`).focus({ preventScroll: true });
        }
        return;
      }
      const card = event.target.closest("[data-start-template]");
      if (card) {
        picked = { id: card.dataset.startTemplate, scrollTop: form.scrollTop };
        draft = autoNamed(templateDraft(PERSONAL_PLAN_TEMPLATES.find(item => item.id === card.dataset.startTemplate), bibleBooks));
        startDate = today = taipeiTodayISO();
        confirmFrom = "choose";
        show("confirm");
      }
    });

    form.addEventListener("change", () => {
      if (step === "helper") {
        readHelper();
        $("[data-start-books]").hidden = helper.range !== "custom";
        $("[data-start-weekdays]").hidden = helper.week !== "custom";
        showError("");
      } else if (step === "confirm") {
        draft.name = $("#personal-plan-start-name").value;
        startDate = $("#personal-plan-start-date").value;
        renderPreview();
      }
    });

    form.addEventListener("submit", event => {
      event.preventDefault();
      if (step === "helper") {
        readHelper();
        const result = helperResult();
        if (!result.ok) return showError(result.message);
        const plan = resolvePlanDraft(result.draft, today, bibleBooks);
        if (!plan.ok) return showError(plan.message);
        draft = autoNamed(result.draft);
        startDate = today = taipeiTodayISO();
        confirmFrom = "helper";
        return show("confirm");
      }
      if (step !== "confirm") return;
      draft.name = $("#personal-plan-start-name").value;
      startDate = $("#personal-plan-start-date").value;
      const plan = resolveDraft();
      if (!plan.ok) return showError(plan.message);
      const input = {
        name: draft.name,
        isFixed: true,
        startDate: plan.startDate,
        endDate: plan.endDate,
        books: draft.books,
        restWeekdays: draft.restWeekdays
      };
      const built = buildPersonalPlanFields(input, today, takenNames);
      if (!built.ok) return showError(built.message);
      close(input);
    });

    show("choose");
  });
}
