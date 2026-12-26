import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

// #795：首頁「測驗宣示」彈窗要顯示那份考卷自己的宣示，不能是 index.html 寫死的舊文字。

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const modalHtml = new JSDOM(indexHtml).window.document.getElementById("quiz-pledge-modal").outerHTML;

const OPEN_AT = "2026-12-26T16:00:00Z";
const exam = (paperId, title) => ({
  paperId, title, headline: title, body: "說明", status: "published", canEnter: false,
  openAt: OPEN_AT, closeAt: "2026-12-27T15:59:00Z", serverNow: "2026-12-26T14:00:00Z"
});
const pledgeOf = text => ({
  success: true,
  data: { state: "not_open", paper: { pledge: {
    openText: `${text}開放說明`, rules: [`${text}規則一`, "<b>規則二</b>"], consentTemplate: "我是{name}，會遵守規則。"
  } } }
});

let dom;
let getExamForAttempt;
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const modal = () => document.getElementById("quiz-pledge-modal");
const press = paperId => document.querySelector(`[data-exam-paper-id="${paperId}"] [data-exam-primary="pledge"]`).click();
const contentHidden = () => document.getElementById("quiz-pledge-content").classList.contains("hidden");

beforeEach(async () => {
  vi.resetModules();
  dom = new JSDOM(`<!doctype html><body>
    <section id="quiz-announcement-banner" class="hidden"><div id="exam-home-banner"></div></section>${modalHtml}</body>`,
  { url: "https://example.test" });
  getExamForAttempt = vi.fn(async id => pledgeOf(id));
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("location", dom.window.location);
  vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
  vi.stubGlobal("state", { currentUser: { id: "u1", name: "測試<i>會友" } });
  vi.stubGlobal("escapeHTML", value => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
  vi.stubGlobal("hydrateIcons", () => {});
  vi.stubGlobal("showToast", vi.fn());
  vi.stubGlobal("changeVerseCardBackground", () => {});
  vi.stubGlobal("db", {
    getExamHomeExams: vi.fn(async () => ({ data: [exam("p1", "第一份"), exam("p2", "第二份")] })),
    getExamForAttempt
  });
  vi.spyOn(globalThis, "setInterval").mockReturnValue(0);
  await import("../js/modules/home.js");
  await window.refreshExamHomeBanner();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  dom.window.close();
});

describe("首頁測驗宣示彈窗", () => {
  it("index.html 沒有寫死日期和時限", () => {
    expect(modal().textContent).not.toMatch(/\d+\/\d+|\d+\s*分鐘/);
  });

  it("顯示按下的那份考卷自己的宣示，並跳脫使用者輸入", async () => {
    press("p2");
    await flush();
    expect(getExamForAttempt).toHaveBeenCalledWith("p2");
    expect(modal().classList.contains("hidden")).toBe(false);
    expect(contentHidden()).toBe(false);
    expect(document.getElementById("quiz-pledge-open").textContent).toBe("p2開放說明");
    expect([...document.querySelectorAll("#quiz-pledge-rules li")].map(li => li.textContent)).toEqual(["p2規則一", "<b>規則二</b>"]);
    expect(document.getElementById("quiz-pledge-name-line").textContent).toBe("我是測試<i>會友，會遵守規則。");
  });

  it("讀不到時顯示失敗，再打開一次就能重讀", async () => {
    getExamForAttempt.mockResolvedValueOnce({ success: false, message: "x" });
    press("p1");
    await flush();
    expect(document.getElementById("quiz-pledge-status").textContent).toContain("讀不到宣示內容");
    expect(contentHidden()).toBe(true);

    window.closeQuizPledgeModal();
    press("p1");
    await flush();
    expect(contentHidden()).toBe(false);
  });

  it("沒有設定宣示時直接說明", async () => {
    getExamForAttempt.mockResolvedValueOnce({ success: true, data: { paper: { pledge: { openText: "", rules: [], consentTemplate: "" } } } });
    press("p1");
    await flush();
    expect(document.getElementById("quiz-pledge-status").textContent).toContain("還沒有設定宣示內容");
    expect(contentHidden()).toBe(true);
  });

  it("新程式配到舊的 index.html 時提示重新整理，不會出錯", async () => {
    modal().innerHTML = "<p>舊內容</p>";
    press("p1");
    await flush();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("重新整理"));
    expect(modal().classList.contains("hidden")).toBe(true);
  });

  it("先按的那份比較晚回來時，不會蓋掉後按的那份", async () => {
    let finishFirst;
    getExamForAttempt.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    press("p1");
    press("p2");
    await flush();
    finishFirst(pledgeOf("p1"));
    await flush();
    expect(document.getElementById("quiz-pledge-open").textContent).toBe("p2開放說明");
  });
});
