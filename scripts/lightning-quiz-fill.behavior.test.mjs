// #762 雲柱測驗後台：填空題——可接受的答案一行一個，存檔時 answerKey 是字串陣列。
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { readLegacyIndexHtml } from "./lib/legacy-markup.mjs";

const ORIGIN = "https://aaaaaaaaaaaaaaaaaaaa.supabase.co";

let dom;
let dbStub;
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const indexHtml = readLegacyIndexHtml();
const sectionHtml = indexHtml.slice(
  indexHtml.indexOf('<div id="admin-section-lightning-quiz"'),
  indexHtml.indexOf('<div id="admin-section-settings"')
);
const sheetsHtml = indexHtml.slice(
  indexHtml.indexOf("<!-- lightning-quiz-sheets:start -->"),
  indexHtml.indexOf("<!-- lightning-quiz-sheets:end -->")
);

async function setup({ questions = [] } = {}) {
  vi.resetModules();
  vi.doMock("../js/modules/quiz-image-upload.mjs", () => ({
    QUIZ_IMAGE_ACCEPT: "image/png,image/jpeg,image/webp",
    QUIZ_OPTION_IMAGE_MAX_WIDTH: 1000,
    canUploadQuizImage: () => true,
    uploadQuizImageFile: vi.fn(async () => "x.webp"),
    setQuizImageUploader: () => {}
  }));
  dbStub = {
    adminListLightningQuizQuestions: vi.fn(async () => ({ success: true, data: questions })),
    adminGetLightningQuizTrend: vi.fn(async () => ({ success: true, data: { days: [] } })),
    adminGetLightningQuizWeek: vi.fn(async () => ({ success: true, data: { questions: [] } })),
    adminGetLightningQuizSettings: vi.fn(async () => ({ success: true, data: { weekdays: [1, 3, 5], timeStart: "07:00", timeEnd: "10:00" } })),
    adminUpsertLightningQuizQuestion: vi.fn(async () => ({ success: true, data: { id: "new-1" } }))
  };
  dom = new JSDOM(`<!doctype html><body><section class="view-pane active">${sectionHtml.replace("admin-section-panel hidden", "admin-section-panel")}</section>${sheetsHtml}</body>`, { url: "https://example.test" });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("sessionStorage", dom.window.sessionStorage);
  vi.stubGlobal("localStorage", dom.window.localStorage);
  vi.stubGlobal("state", { currentUser: { role: "admin" }, activePlan: null });
  // 區塊和附圖用 JSON 存在屬性裡，要真的跳脫引號
  vi.stubGlobal("escapeHTML", value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c])));
  vi.stubGlobal("hydrateIcons", () => {});
  vi.stubGlobal("showToast", vi.fn());
  vi.stubGlobal("db", dbStub);
  vi.stubGlobal("SUPABASE_CONFIG", { url: ORIGIN });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.showConfirmDialog = vi.fn(async () => true);
  const { renderAdminLightningQuizQuestions } = await import("../js/modules/admin.js?lq-fill");
  await renderAdminLightningQuizQuestions();
  await flush();
}

afterEach(() => {
  vi.doUnmock("../js/modules/quiz-image-upload.mjs");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  dom?.window.close();
});

const body = () => document.getElementById("admin-lightning-quiz-question-body");

async function save() {
  document.getElementById("admin-lightning-quiz-save").click();
  await flush();
  return dbStub.adminUpsertLightningQuizQuestion.mock.calls.at(-1)?.[0];
}

describe("雲柱測驗後台：填空題（#762）", () => {
  it("選填空、一行一個正確答案，存檔時 answerKey 是去掉空白和重複的陣列", async () => {
    await setup();
    document.getElementById("admin-lightning-quiz-create").click();
    const typeSelect = body().querySelector('[data-field="type"]');
    typeSelect.value = "fill";
    typeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    expect(body().querySelector("[data-option-row]")).toBeNull();
    body().querySelector('[data-field="stem"]').value = "這 7 年小明的資產累積為多少？";
    body().querySelector("[data-fill-answers]").value = " 630 \n\n630\n630舍克勒";
    document.getElementById("admin-lightning-quiz-rise-date").value = "2099-01-09";
    const saved = await save();
    expect(saved.questionType).toBe("fill");
    expect(saved.payload).toEqual({ stem: "這 7 年小明的資產累積為多少？" });
    expect(saved.answerKey).toEqual(["630", "630舍克勒"]);
  });

  it("正確答案全是數字時存成只能輸入數字，單位一起存（#764）", async () => {
    await setup();
    document.getElementById("admin-lightning-quiz-create").click();
    const typeSelect = body().querySelector('[data-field="type"]');
    typeSelect.value = "fill";
    typeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    const unit = body().querySelector("[data-fill-unit]");
    expect(unit.getAttribute("maxlength")).toBe("10");
    body().querySelector('[data-field="stem"]').value = "這 7 年小明的資產累積為多少？";
    body().querySelector("[data-fill-answers]").value = "630";
    unit.value = " 舍克勒 ";
    document.getElementById("admin-lightning-quiz-rise-date").value = "2099-01-09";
    const saved = await save();
    expect(saved.payload).toEqual({ stem: "這 7 年小明的資產累積為多少？", numericOnly: true, unit: "舍克勒" });
    expect(saved.answerKey).toEqual(["630"]);
  });

  it("沒有填正確答案不能存", async () => {
    await setup();
    document.getElementById("admin-lightning-quiz-create").click();
    const typeSelect = body().querySelector('[data-field="type"]');
    typeSelect.value = "fill";
    typeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    body().querySelector('[data-field="stem"]').value = "多少？";
    document.getElementById("admin-lightning-quiz-rise-date").value = "2099-01-09";
    expect(await save()).toBeUndefined();
    expect(showToast).toHaveBeenCalledWith("請完整填寫題目內容（含正確答案）後再儲存。");
  });
});
