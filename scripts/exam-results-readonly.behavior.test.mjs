// 後台唯讀名單（#743）的大測驗：每張試卷的作答與成績（統計），沒有題目、設定、批改，也沒有匯出。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

let dom;
let renderExamPanel;

const papers = [
  { id: "p2", title: "大測驗 第二次", status: "closed", openAt: "2026-11-01T00:00:00Z", closeAt: "2026-11-02T00:00:00Z" },
  { id: "p1", title: "大測驗 第一次", status: "closed", openAt: "2026-10-01T00:00:00Z", closeAt: "2026-10-02T00:00:00Z" }
];
const stats = paperId => ({
  success: true,
  data: {
    scope: "all",
    prVisible: true,
    paper: { title: papers.find(p => p.id === paperId).title, linkedPlanId: null },
    overall: { submitted: 3, graded: 3, inProgress: 0 },
    byRegion: [], byZone: [{ region: "北區", name: "信義牧區", count: 3, graded: 3, avgTotal: 88, pr: null }], byGroup: [], byTeamSize: [], teamRanking: [], byQuestion: [],
    roster: [{ name: "王小明", greatRegion: "北區", pastoralZone: "信義牧區", smallGroup: "A 組", status: "graded", totalScore: 88 }]
  }
});
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(async () => {
  vi.resetModules();
  dom = new JSDOM(`<!doctype html><body><div id="admin-exam-root"></div></body>`, { url: "https://example.test" });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("localStorage", dom.window.localStorage);
  vi.stubGlobal("requestAnimationFrame", fn => fn());
  vi.stubGlobal("state", { currentUser: { role: "member" }, globalPlans: [] });
  vi.stubGlobal("getUserRoleCode", () => "member");
  vi.stubGlobal("escapeHTML", value => String(value));
  vi.stubGlobal("hydrateIcons", () => {});
  vi.stubGlobal("db", {
    getFeatureSetting: vi.fn(async () => ({ enabled: true, error: null })),
    listExamResultPapers: vi.fn(async () => ({ success: true, data: { papers } })),
    getExamStats: vi.fn(async paperId => stats(paperId)),
    getExamPaperAdmin: vi.fn(async () => ({ success: false, message: "不該呼叫" })),
    getExamHomeBanner: vi.fn(async () => ({ data: null, error: null })),
    exportExamAnswers: vi.fn()
  });
  const { setResultsReadOnly } = await import("../js/modules/admin-results-readonly.mjs");
  setResultsReadOnly(true);
  ({ renderExamPanel } = await import("../js/modules/exam.js"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  dom.window.close();
});

describe("大測驗 後台唯讀名單（#743）", () => {
  it("列出試卷、看選中那張的統計；沒有題目／設定分頁、沒有建立試卷、沒有匯出", async () => {
    const root = document.getElementById("admin-exam-root");
    await renderExamPanel(root);
    await flush();
    expect(db.listExamResultPapers).toHaveBeenCalled();
    expect(db.getExamPaperAdmin).not.toHaveBeenCalled();
    expect(db.getExamHomeBanner).not.toHaveBeenCalled();
    expect(db.getExamStats.mock.calls[0][0]).toBe("p2");
    const picker = root.querySelector("#exam-results-picker");
    expect([...picker.options].map(option => option.textContent)).toEqual(["大測驗 第二次", "大測驗 第一次"]);
    expect(root.textContent).toContain("王小明");
    for (const selector of ["[data-exam-sub]", "#exam-create-paper", "#exam-stats-csv", "#exam-zone-csv", "#exam-answers-csv", "#exam-short-txt", "#exam-teamrank-csv"]) {
      expect(root.querySelector(selector), selector).toBeNull();
    }

    picker.value = "p1";
    picker.dispatchEvent(new dom.window.Event("change"));
    await flush();
    await flush();
    expect(db.getExamStats.mock.calls.at(-1)[0]).toBe("p1");
    expect(root.querySelector("#exam-results-picker").value).toBe("p1");
    expect(db.exportExamAnswers).not.toHaveBeenCalled();
  });

  it("沒有可看的試卷就說一句話", async () => {
    db.listExamResultPapers.mockResolvedValue({ success: true, data: { papers: [] } });
    const root = document.getElementById("admin-exam-root");
    await renderExamPanel(root);
    expect(root.textContent).toContain("目前沒有可檢視成績的試卷。");
    expect(db.getExamStats).not.toHaveBeenCalled();
  });
});
