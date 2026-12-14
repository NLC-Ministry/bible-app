// #761 雲柱測驗後台：單選／多選的每個選項可以在題目附圖上框一個區塊（payload.optionRegions，
// 相對圖片寬高的 0–1 比例），會友直接點圖作答。框選是全螢幕層，在圖上拖曳畫框。
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { readLegacyIndexHtml } from "./lib/legacy-markup.mjs";

const ORIGIN = "https://aaaaaaaaaaaaaaaaaaaa.supabase.co";
const NAME = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f.webp";
const IMAGE_SRC = `${ORIGIN}/storage/v1/object/public/quiz-images/${NAME}`;
const REGIONS = [
  { x: 0.3, y: 0.5, w: 0.15, h: 0.2 },
  { x: 0.65, y: 0.4, w: 0.15, h: 0.2 },
  { x: 0.4, y: 0.78, w: 0.08, h: 0.1 },
  { x: 0.45, y: 0.82, w: 0.09, h: 0.12 }
];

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

const existingQuestion = () => ({
  id: "lq-1",
  status: "draft",
  riseDate: "2099-01-05",
  riseTimeStart: "07:00:00",
  riseTimeEnd: "10:00:00",
  questionType: "multiple",
  payload: {
    stem: "哪一隻牛和羊是要獻上的？",
    image: { src: IMAGE_SRC, alt: "農舍" },
    options: ["棚邊吃草的牛", "耕地的牛", "沒剪毛的羊", "剪過毛的羊"],
    optionRegions: REGIONS
  },
  answerKey: [0, 2],
  explanation: ""
});

async function setup({ questions = [] } = {}) {
  vi.resetModules();
  vi.doMock("../js/modules/quiz-image-upload.mjs", () => ({
    QUIZ_IMAGE_ACCEPT: "image/png,image/jpeg,image/webp",
    QUIZ_OPTION_IMAGE_MAX_WIDTH: 1000,
    canUploadQuizImage: () => true,
    uploadQuizImageFile: vi.fn(async () => NAME),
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
  const { renderAdminLightningQuizQuestions } = await import("../js/modules/admin.js?lq-image-regions");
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
const fieldset = () => body().querySelector("fieldset");
const rows = () => Array.from(body().querySelectorAll("[data-option-row]"));

async function openNewWithImage() {
  await setup();
  document.getElementById("admin-lightning-quiz-create").click();
  const input = fieldset().querySelector("[data-lq-image-file]");
  const file = new dom.window.File(["x"], "farm.png", { type: "image/png" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await flush();
  await flush();
}

// 在框選層的圖上從 (x1,y1) 拖到 (x2,y2)，座標是圖上 0–1 比例（圖當作 1000×500）
function drawRegion(row, [x1, y1], [x2, y2]) {
  row.querySelector("[data-option-region-edit]").click();
  const editor = document.querySelector(".admin-region-editor");
  const stage = editor.querySelector("[data-region-stage]");
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 500, right: 1000, bottom: 500 });
  const fire = (type, x, y) => stage.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, clientX: x * 1000, clientY: y * 500 }));
  fire("pointerdown", x1, y1);
  fire("pointermove", (x1 + x2) / 2, (y1 + y2) / 2);
  fire("pointermove", x2, y2);
  fire("pointerup", x2, y2);
  return editor;
}

function fillQuestion(texts) {
  body().querySelector('[data-field="stem"]').value = "哪一隻牛和羊是要獻上的？";
  rows().forEach((row, index) => { row.querySelector("[data-option-text]").value = texts[index] ?? `選項${index + 1}`; });
  document.getElementById("admin-lightning-quiz-rise-date").value = "2099-01-05";
}

async function save() {
  document.getElementById("admin-lightning-quiz-save").click();
  await flush();
  return dbStub.adminUpsertLightningQuizQuestion.mock.calls.at(-1)?.[0];
}

describe("雲柱測驗後台：圖上區塊（#761）", () => {
  it("替每個選項在附圖上拖出一個框，存檔時帶進 optionRegions", async () => {
    await openNewWithImage();
    const typeSelect = body().querySelector('[data-field="type"]');
    typeSelect.value = "multiple";
    typeSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    body().querySelector("[data-option-add]").click();
    body().querySelector("[data-option-add]").click();
    expect(rows()).toHaveLength(4);

    REGIONS.forEach((region, index) => {
      const editor = drawRegion(rows()[index], [region.x + region.w, region.y + region.h], [region.x, region.y]);
      expect(editor.querySelector("[data-region-save]").disabled).toBe(false);
      editor.querySelector("[data-region-save]").click();
      expect(document.querySelector(".admin-region-editor")).toBeNull();
      expect(rows()[index].querySelector("[data-option-region-edit]").textContent).toBe("重新框選");
    });

    fillQuestion(["棚邊吃草的牛", "耕地的牛", "沒剪毛的羊", "剪過毛的羊"]);
    rows()[0].querySelector("[data-option-correct]").click();
    rows()[2].querySelector("[data-option-correct]").click();
    const saved = await save();
    expect(saved.questionType).toBe("multiple");
    expect(saved.payload.optionRegions).toEqual(REGIONS);
    expect(saved.answerKey).toEqual([0, 2]);
  });

  it("框選畫面按取消不改區塊；沒拖過不能按完成", async () => {
    await openNewWithImage();
    rows()[0].querySelector("[data-option-region-edit]").click();
    const editor = document.querySelector(".admin-region-editor");
    expect(editor.querySelector("[data-region-save]").disabled).toBe(true);
    editor.querySelector("[data-region-cancel]").click();
    expect(document.querySelector(".admin-region-editor")).toBeNull();
    expect(rows()[0].hasAttribute("data-option-region")).toBe(false);
  });

  it("框選畫面把選項文字當純文字顯示，不當 HTML 解讀", async () => {
    await openNewWithImage();
    rows()[0].querySelector("[data-option-text]").value = '<img src=x onerror="alert(1)">牛';
    rows()[0].querySelector("[data-option-region-edit]").click();
    const editor = document.querySelector(".admin-region-editor");
    const title = editor.querySelector("[data-region-title]");
    expect(title.textContent).toBe('在圖上拖曳，框出第 1 個選項「<img src=x onerror="alert(1)">牛」');
    expect(title.querySelector("img")).toBeNull();
    expect(editor.querySelectorAll("img")).toHaveLength(1);
    expect(editor.querySelector("[data-region-stage] img").getAttribute("src")).toContain("quiz-images");
  });

  it("只框了一部分選項不能存，提示要框完", async () => {
    await openNewWithImage();
    drawRegion(rows()[0], [0.1, 0.1], [0.3, 0.3]).querySelector("[data-region-save]").click();
    fillQuestion([]);
    rows()[1].querySelector("[data-option-correct]").click();
    expect(await save()).toBeUndefined();
    expect(showToast).toHaveBeenCalledWith("圖上區塊還沒框完：每個選項都要在圖上框一個區塊，或把框過的都清除。");

    rows()[0].querySelector("[data-option-region-clear]").click();
    expect(rows()[0].hasAttribute("data-option-region")).toBe(false);
    expect(await save()).not.toHaveProperty("payload.optionRegions");
  });

  it("沒有題目附圖時不能框選", async () => {
    await setup();
    document.getElementById("admin-lightning-quiz-create").click();
    rows()[0].querySelector("[data-option-region-edit]").click();
    expect(document.querySelector(".admin-region-editor")).toBeNull();
    expect(showToast).toHaveBeenCalledWith("請先加入題目附圖，再在圖上框選。");
  });

  it("編輯既有題目時區塊原樣存回，詳情畫面在圖上標出選項字母和正解", async () => {
    await setup({ questions: [existingQuestion()] });
    document.querySelector('[data-admin-lightning-quiz-id="lq-1"]').click();
    const boxes = document.querySelectorAll(".quiz-image-regions--review .quiz-image-region");
    expect(boxes).toHaveLength(4);
    expect(Array.from(boxes).map(box => box.textContent.trim())).toEqual(["A", "B", "C", "D"]);
    expect(Array.from(boxes).map(box => box.classList.contains("is-right"))).toEqual([true, false, true, false]);

    document.querySelector('[data-lq-detail-action="edit"]').click();
    expect(rows().every(row => row.hasAttribute("data-option-region"))).toBe(true);
    const saved = await save();
    
    expect(saved.payload.optionRegions).toEqual(REGIONS);
  });
});
