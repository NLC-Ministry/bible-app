// 大測驗題目附圖與固定題序（#792）：在 jsdom 真的把作答頁畫出來
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { examOptionOrder, examQuestionOrder, keepExamDisplayFields } from "../js/modules/exam-display.mjs";

const ORIGIN = "https://example.supabase.co";
const SRC = `${ORIGIN}/storage/v1/object/public/quiz-images/00000000-0000-4000-8000-000000000001.webp`;
const IMAGE = { src: SRC, alt: "題目附圖" };
let dom, db, mountExamRunner, runner;

const single = (id, position, extra = {}) => ({ id, section: "single", position, points: 1, payload: { stem: id, options: ["A", "B", "C"], ...extra } });
const open = async (questions, layout) => {
  db.getExamForAttempt.mockResolvedValue({ success: true, data: {
    state: "open", paper: { id: "p1", title: "測驗", mode: "live" },
    attempt: { id: "a1", status: "in_progress", secondsRemaining: 3600, paperSnapshot: { questions }, layout, savedAnswers: {} }
  } });
  runner = mountExamRunner({ paperId: "p1", standalone: true });
  await vi.waitFor(() => expect(document.querySelector("[data-exam-q]")).toBeTruthy());
};
const shownQuestions = () => [...document.querySelectorAll("[data-exam-q]")].map((n) => n.dataset.examQ);
const shownOptions = (id) => [...document.querySelectorAll(`[data-exam-q="${id}"] input`)].map((n) => Number(n.value));

beforeEach(async () => {
  vi.resetModules();
  dom = new JSDOM("<!doctype html><body></body>", { url: "https://example.test/exam.html?paper=p1" });
  db = {
    getExamForAttempt: vi.fn(),
    saveExamProgress: vi.fn(async () => ({ success: true, data: { secondsRemaining: 3500 } }))
  };
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("localStorage", dom.window.localStorage);
  vi.stubGlobal("location", dom.window.location);
  vi.stubGlobal("SUPABASE_CONFIG", { url: ORIGIN });
  vi.stubGlobal("db", db);
  vi.stubGlobal("escapeHTML", (v) => String(v));
  vi.stubGlobal("hydrateIcons", () => {});
  vi.stubGlobal("confirm", () => true);
  dom.window.showToast = () => {};
  ({ mountExamRunner } = await import("../js/modules/exam.js?exam-question-image"));
});

afterEach(() => {
  try { runner?.detachLifecycle(); } catch (_) {}
  runner = null;
  vi.unstubAllGlobals();
  dom.window.close();
});

describe("作答頁", () => {
  const shuffled = { questionOrder: { single: ["s3", "s1", "s2"] }, optionOrder: { s1: [2, 0, 1], s2: [1, 2, 0], s3: [0, 2, 1] } };

  it("沒有標記的試卷照舊打亂，也沒有附圖", async () => {
    await open([single("s1", 1), single("s2", 2), single("s3", 3)], shuffled);
    expect(shownQuestions()).toEqual(["s3", "s1", "s2"]);
    expect(shownOptions("s1")).toEqual([2, 0, 1]);
    expect(document.querySelector(".quiz-question-image")).toBeNull();
  });

  it("整個大題都標 fixedOrder 就照出題順序；keepOptionOrder 只固定那一題的選項", async () => {
    const fixed = { fixedOrder: true };
    await open([single("s1", 1, { ...fixed, keepOptionOrder: true }), single("s2", 2, fixed), single("s3", 3, fixed)], shuffled);
    expect(shownQuestions()).toEqual(["s1", "s2", "s3"]);
    expect(shownOptions("s1")).toEqual([0, 1, 2]);
    expect(shownOptions("s2")).toEqual([1, 2, 0]);
  });

  it("附圖顯示在題幹下方，點了放大、關掉後答案還在", async () => {
    await open([single("s1", 1, { image: IMAGE })], {});
    const input = document.querySelector('[data-exam-q="s1"] input[value="1"]');
    input.checked = true;
    input.dispatchEvent(new window.Event("change"));
    const image = document.querySelector('[data-exam-q="s1"] .quiz-question-image img');
    expect(image.getAttribute("src")).toBe(SRC);
    image.click();
    expect(document.querySelector(".quiz-image-viewer img").getAttribute("src")).toBe(SRC);
    document.querySelector("[data-quiz-image-close]").click();
    expect(document.querySelector(".quiz-image-viewer")).toBeNull();
    expect(input.checked).toBe(true);
    expect(runner.RESP.s1).toBe(1);
  });

  it("看大圖時時間到，放大視窗會關掉，不蓋住收卷畫面", async () => {
    await open([single("s1", 1, { image: IMAGE })], {});
    document.querySelector(".quiz-question-image__open").click();
    expect(document.querySelector(".quiz-image-viewer")).toBeTruthy();
    runner._lockForTimeout();
    expect(document.querySelector(".quiz-image-viewer")).toBeNull();
  });

  it("外部網址的圖不顯示", async () => {
    await open([single("s1", 1, { image: { src: "https://evil.example/x.png" } })], {});
    expect(document.querySelector(".quiz-question-image")).toBeNull();
  });

  it("排序題重畫時沿用同一張已載入的圖", async () => {
    await open([{ id: "o1", section: "ordering", position: 1, points: 1, payload: { stem: "排", image: IMAGE, items: [{ id: "A", text: "圖 A" }, { id: "B", text: "圖 B" }] } }], {});
    const before = document.querySelector('[data-exam-q="o1"] img');
    runner.RESP.o1 = ["B"];
    runner.rerenderOrder("o1");
    expect(document.querySelector('[data-exam-q="o1"] img')).toBe(before);
    expect(document.querySelectorAll('[data-exam-q="o1"] .exam-order-answer .exam-order-chip')).toHaveLength(1);
  });
});

describe("顯示設定", () => {
  it("只有部分題目標 fixedOrder 時不生效", () => {
    const list = [single("s1", 1, { fixedOrder: true }), single("s2", 2)];
    expect(examQuestionOrder(list, ["s2", "s1"])).toEqual(["s2", "s1"]);
    expect(examQuestionOrder(list, undefined)).toEqual(["s1", "s2"]);
  });

  it("沒有伺服器順序時照原順序", () => {
    expect(examOptionOrder({ options: ["A", "B"] }, undefined)).toEqual([0, 1]);
  });

  it("後台重存題目時只帶走顯示設定", () => {
    expect(keepExamDisplayFields({ stem: "舊", options: ["x"], image: IMAGE, fixedOrder: true, keepOptionOrder: true }))
      .toEqual({ image: IMAGE, fixedOrder: true, keepOptionOrder: true });
    expect(keepExamDisplayFields(undefined)).toEqual({});
  });
});
