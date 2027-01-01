import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { readLegacyIndexHtml } from "./lib/legacy-markup.mjs";

let dom;
let renderAdminLightningQuizStats;
let renderAdminLightningQuizAwards;
let renderAdminLightningQuizQuestions;
let downloads;

const days = [
  { questionId: "q1", status: "published", riseDate: "2026-09-24", attemptedCount: 2, completedCount: 2, correctCount: 1, totalEligible: 10, participationRate: 0.2, avgElapsedMs: 5000 }
];

const results = {
  questionId: "q1",
  status: "published",
  riseDate: "2026-09-24",
  attempts: [
    { name: "王小明", greatRegion: "北區", pastoralZone: "信義牧區", smallGroup: "A 組", regionSort: 1, zoneSort: 1, status: "correct", elapsedMs: 4200, completedAt: "2026-09-24T01:00:00Z" },
    { name: "李小華", greatRegion: "南區", pastoralZone: "前鎮牧區", smallGroup: "B 組", regionSort: 2, zoneSort: 1, status: "wrong", elapsedMs: 9100, completedAt: "2026-09-24T01:02:00Z" }
  ],
  eligible: [
    { greatRegion: "北區", pastoralZone: "信義牧區", regionSort: 1, zoneSort: 1, count: 6 },
    { greatRegion: "南區", pastoralZone: "前鎮牧區", regionSort: 2, zoneSort: 1, count: 4 }
  ]
};

const weekData = {
  weekStart: "2026-09-21",
  weekEnd: "2026-09-27",
  questions: [
    { questionId: "q1", status: "published", riseDate: "2026-09-21", completedCount: 2, correctCount: 1 },
    { questionId: "q2", status: "published", riseDate: "2026-09-23", completedCount: 1, correctCount: 1 }
  ],
  members: [
    { userId: "u1", name: "王小明", greatRegion: "北區", pastoralZone: "信義牧區", smallGroup: "A 組", regionSort: 1, zoneSort: 1, answered: 2, correct: 2, correctElapsedMs: 7000 },
    { userId: "u2", name: "李小華", greatRegion: "南區", pastoralZone: "前鎮牧區", smallGroup: "B 組", regionSort: 2, zoneSort: 1, answered: 1, correct: 0, correctElapsedMs: 0 }
  ],
  eligible: results.eligible
};

const weeks = [
  { weekStart: "2026-09-21", weekEnd: "2026-09-27", questionCount: 2, participants: 2, allAnswered: 1, completedAttempts: 3, correctAttempts: 2, avgElapsedMs: 5000, totalEligible: 10 }
];

// #429 首頁公布前三名：9/21 有 5 人答對、9/23 有 1 人
const rankingData = {
  weekStart: "2026-09-21",
  weekEnd: "2026-09-27",
  allEnded: true,
  days: [
    { questionId: "q1", riseDate: "2026-09-21", ended: true, candidates: [
      { userId: "u1", name: "甲", pastoralZone: "中永和", elapsedMs: 5000 },
      { userId: "u2", name: "乙", pastoralZone: "文山", elapsedMs: 6000 },
      { userId: "u3", name: "丙", pastoralZone: "", elapsedMs: 7000 },
      { userId: "u4", name: "丁", pastoralZone: "新莊2", elapsedMs: 8000 },
      { userId: "u5", name: "戊", pastoralZone: "中山1", elapsedMs: 9000 }
    ] },
    { questionId: "q2", riseDate: "2026-09-23", ended: true, candidates: [
      { userId: "u1", name: "甲", pastoralZone: "中永和", elapsedMs: 4000 }
    ] }
  ],
  publication: null
};

// #747 題目清單：一題已結束（有更正過的正解）、一題草稿
const lqQuestions = [
  { id: "lq-ended", riseDate: "2026-09-21", riseTimeStart: "07:00:00", riseTimeEnd: "10:00:00", questionType: "single", payload: { stem: "已結束的題目", options: ["甲", "乙"] }, answerKey: 1, explanation: "因為是乙", status: "published", locked: true },
  { id: "lq-draft", riseDate: "2099-01-05", riseTimeStart: "07:00:00", riseTimeEnd: "10:00:00", questionType: "single", payload: { stem: "還沒排程的草稿", options: ["甲", "乙"] }, answerKey: 0, explanation: "", status: "draft", locked: false }
];

// 有人在唯讀名單上的答對名單（#747）：u1、u3 在名單上
const rankingWithViewers = () => ({
  ...rankingData,
  days: rankingData.days.map(day => ({ ...day, candidates: day.candidates.map(c => ({ ...c, isViewer: c.userId === "u1" || c.userId === "u3" })) }))
});

const change = (field, value, type = "change") => {
  field.value = value;
  field.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
};

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

// 用 index.html 裡真正的雲柱測驗區塊（作答明細是它裡面的完整頁面，#317）
const indexHtml = readLegacyIndexHtml();
const sectionHtml = indexHtml.slice(
  indexHtml.indexOf('<div id="admin-section-lightning-quiz"'),
  indexHtml.indexOf('<div id="admin-section-settings"')
);
// 題目面板（#747 唯讀名單看題目）在雲柱區塊外面
const sheetsHtml = indexHtml.slice(
  indexHtml.indexOf("<!-- lightning-quiz-sheets:start -->"),
  indexHtml.indexOf("<!-- lightning-quiz-sheets:end -->")
);

beforeEach(async () => {
  vi.resetModules();
  dom = new JSDOM(`<!doctype html><body><section class="view-pane active">${sectionHtml}</section>${sheetsHtml}</body>`, { url: "https://example.test" });
  downloads = [];
  vi.stubGlobal("window", dom.window);
  await import("../js/copy/zh-Hant.js");
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("sessionStorage", dom.window.sessionStorage);
  vi.stubGlobal("state", { currentUser: { role: "admin" }, activePlan: null });
  vi.stubGlobal("escapeHTML", value => String(value));
  vi.stubGlobal("hydrateIcons", () => {});
  vi.stubGlobal("showToast", vi.fn());
  vi.stubGlobal("db", {
    adminGetLightningQuizTrend: vi.fn(async () => ({ success: true, data: { days } })),
    adminGetLightningQuizResults: vi.fn(async () => ({ success: true, data: results })),
    adminGetLightningQuizWeek: vi.fn(async () => ({ success: true, data: weekData })),
    adminGetLightningQuizWeeks: vi.fn(async () => ({ success: true, data: { weeks } })),
    adminGetLightningQuizWeekRanking: vi.fn(async () => ({ success: true, data: rankingData })),
    adminPublishLightningQuizWeekRanking: vi.fn(async () => ({ success: true, data: { displayUntil: "2026-09-29" } })),
    adminRevokeLightningQuizWeekRanking: vi.fn(async () => ({ success: true, data: { revoked: true } })),
    adminListLightningQuizVouchers: vi.fn(async () => ({ success: true, data: { vouchers: [] } })),
    adminSetLightningQuizVoucherRedeemed: vi.fn(async () => ({ success: true, data: {} })),
    adminSetLightningQuizVouchersExpiry: vi.fn(async (ids) => ({ success: true, data: { updated: ids.length, skipped: 0 } })),
    adminGetLightningQuizSettings: vi.fn(async () => ({ success: false })),
    adminListVoucherMerchants: vi.fn(async () => ({ success: true, data: { merchants: [] } })),
    adminListLightningQuizQuestions: vi.fn(async () => ({ success: true, data: lqQuestions }))
  });
  dom.window.showConfirmDialog = vi.fn(async () => true);
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  // 攔截 CSV 下載：記下 Blob 內容與檔名，不真的觸發瀏覽器下載
  vi.spyOn(URL, "createObjectURL").mockImplementation(blob => { downloads.push({ blob }); return "blob:test"; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  dom.window.HTMLAnchorElement.prototype.click = function () { downloads[downloads.length - 1].filename = this.getAttribute("download"); };
  ({ renderAdminLightningQuizStats, renderAdminLightningQuizAwards, renderAdminLightningQuizQuestions } = await import("../js/modules/admin.js?admin-lightning-quiz-analytics"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  dom.window.close();
});

describe("雲柱測驗 作答明細", () => {
  it("opens overview, zone and region tables for a question and exports each as CSV", async () => {
    await renderAdminLightningQuizStats();
    document.querySelector('[data-lq-stats-tab="daily"]').click();
    document.querySelector('[data-lightning-quiz-detail="q1"]').click();
    await flush();

    expect(db.adminGetLightningQuizResults).toHaveBeenCalledWith("q1");
    // 作答明細是完整頁面：雲柱測驗主畫面先隱藏
    const page = document.getElementById("admin-lightning-quiz-results");
    expect(page.classList.contains("hidden")).toBe(false);
    expect(document.querySelector(".admin-lq").classList.contains("hidden")).toBe(true);
    expect(document.getElementById("admin-lightning-quiz-results-title").textContent).toContain("作答明細");
    const detail = document.getElementById("admin-lightning-quiz-results-body");
    // 名次（#316）：答對的有名次，答錯的顯示「—」
    const rows = [...detail.querySelectorAll("[data-lq-overview-body] tr")].map(row => [...row.cells].slice(0, 2).map(cell => cell.textContent));
    expect(rows).toEqual([["1", "王小明"], ["—", "李小華"]]);
    expect(document.querySelector("[data-lightning-quiz-leaderboard]")).toBeNull();
    expect(detail.textContent).toContain("牧區分析");
    expect(detail.textContent).toContain("大區分析");
    expect(detail.textContent).toContain("全教會合計");

    // 篩選「答錯」後匯出，只匯出篩選後的名單
    const status = detail.querySelector("[data-lq-overview-status]");
    status.value = "wrong";
    status.dispatchEvent(new dom.window.Event("change"));
    expect(detail.querySelector("[data-lq-overview-body]").textContent).not.toContain("王小明");

    detail.querySelector('[data-lq-export="overview"]').click();
    detail.querySelector('[data-lq-detail-tab="zone"]').click();
    detail.querySelector('[data-lq-export="zone"]').click();
    detail.querySelector('[data-lq-detail-tab="region"]').click();
    detail.querySelector('[data-lq-export="region"]').click();
    expect(downloads.map(d => d.filename)).toEqual([
      "雲柱測驗_作答總覽_2026-09-24.csv",
      "雲柱測驗_牧區分析_2026-09-24.csv",
      "雲柱測驗_大區分析_2026-09-24.csv"
    ]);
    const overviewCsv = await downloads[0].blob.text();
    expect(overviewCsv).toContain("李小華");
    expect(overviewCsv).not.toContain("王小明");
    expect(overviewCsv).toContain('"名次","姓名"');

    document.querySelector("#admin-lightning-quiz-results [data-lq-subpage-back]").click();
    await flush();
    expect(page.classList.contains("hidden")).toBe(true);
    expect(document.querySelector(".admin-lq").classList.contains("hidden")).toBe(false);
  });

  it("opens on the weekly view: summary, leaderboard, org tables, per-question detail and CSV exports", async () => {
    await renderAdminLightningQuizStats();
    await flush();

    const panel = document.querySelector('[data-lq-stats-panel="week"]');
    expect(panel.classList.contains("hidden")).toBe(false);
    expect(document.querySelector('[data-lq-stats-panel="daily"]').classList.contains("hidden")).toBe(true);
    expect(db.adminGetLightningQuizWeek).toHaveBeenCalledTimes(1);
    expect(db.adminGetLightningQuizWeek.mock.calls[0][0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const text = panel.textContent;
    expect(text).toContain("本週");
    expect(text).toContain("2 / 10 人（20.0%）");
    expect(text).toContain("2 題全答");
    expect(text).toContain("1. 王小明");
    expect(text).not.toContain("2. 李小華"); // 沒答對的人不上榜
    expect(text).toContain("大區分析");
    expect(text).toContain("牧區分析");
    // 統計只看數字（#620）：公布前三名與兌換券搬到「得獎與兌換」分頁
    expect([...document.querySelectorAll("[data-lq-stats-tab]")].map(tab => tab.textContent)).toEqual(["每週統計", "週趨勢", "逐日明細"]);
    expect(panel.querySelector("[data-lq-week-ranking]")).toBeNull();
    expect(panel.querySelector("[data-lq-week-vouchers]")).toBeNull();

    panel.querySelector('[data-lq-week-question="q1"]').click();
    await flush();
    expect(db.adminGetLightningQuizResults).toHaveBeenCalledWith("q1");
    expect(document.getElementById("admin-lightning-quiz-results").classList.contains("hidden")).toBe(false);
    document.querySelector("#admin-lightning-quiz-results [data-lq-subpage-back]").click();
    await flush();

    panel.querySelector('[data-lq-week-export="members"]').click();
    panel.querySelector('[data-lq-week-export="region"]').click();
    panel.querySelector('[data-lq-week-export="zone"]').click();
    expect(downloads.map(d => d.filename)).toEqual([
      "雲柱測驗_週名單_2026-09-21週.csv",
      "雲柱測驗_週大區分析_2026-09-21週.csv",
      "雲柱測驗_週牧區分析_2026-09-21週.csv"
    ]);
    expect(await downloads[0].blob.text()).toContain('"1","王小明"');
  });


  it("shows newest daily rows first, computes growth chronologically, and opens details from page 2 (#819)", async () => {
    const timeline = Array.from({ length: 21 }, (_, index) => ({
      ...days[0], questionId: "daily-" + index,
      riseDate: "2026-09-" + String(index === 0 ? 1 : index + 2).padStart(2, "0"),
      participationRate: index === 0 ? 0.1 : index === 1 ? 0.2 : 0.3
    }));
    db.adminGetLightningQuizTrend.mockResolvedValue({ success: true, data: { days: timeline } });
    await renderAdminLightningQuizStats();
    document.querySelector('[data-lq-stats-tab="daily"]').click();
    const panel = document.querySelector('[data-lq-stats-panel="daily"]');
    expect(panel.querySelectorAll("tbody tr")).toHaveLength(20);
    expect(panel.querySelector("tbody tr").dataset.lightningQuizStatsRow).toBe("daily-20");
    expect(panel.querySelector("tbody tr:last-child").cells[2].textContent).toBe("+100%");
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue({ top: -50 });
    const scroll = vi.spyOn(panel, "scrollIntoView");
    panel.querySelector('[data-lq-page="next"]').click();
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "instant" });
    expect(panel.querySelector("tbody tr").cells[2].textContent).toBe("—");
    panel.querySelector('[data-lightning-quiz-detail="daily-0"]').click();
    expect(db.adminGetLightningQuizResults).toHaveBeenCalledWith("daily-0");
  });


  it("compares adjacent server rows even when two questions share a date (#819)", async () => {
    const timeline = [
      { ...days[0], questionId: "earlier", riseDate: "2026-09-21", participationRate: 0.1 },
      { ...days[0], questionId: "first", riseDate: "2026-09-23", publishedAt: "2026-09-23T01:00:00Z", participationRate: 0.2 },
      { ...days[0], questionId: "second", riseDate: "2026-09-23", publishedAt: "2026-09-23T02:00:00Z", participationRate: 0.3 }
    ];
    db.adminGetLightningQuizTrend.mockResolvedValue({ success: true, data: { days: timeline } });
    await renderAdminLightningQuizStats();
    document.querySelector('[data-lq-stats-tab="daily"]').click();
    const rows = [...document.querySelectorAll('[data-lq-stats-panel="daily"] tbody tr')];
    expect(rows.map(row => [row.dataset.lightningQuizStatsRow, row.cells[2].textContent]))
      .toEqual([["second", "+50%"], ["first", "+100%"], ["earlier", "—"]]);
  });

  it("pages the answer roster and pastoral zones while keeping search and exporting all matches (#819)", async () => {
    const attempts = Array.from({ length: 23 }, (_, index) => ({
      ...results.attempts[0], name: (index === 0 ? "其他 " : "名單 ") + index, pastoralZone: "牧區 " + index,
      elapsedMs: 4200 + index
    }));
    db.adminGetLightningQuizResults.mockResolvedValue({ success: true, data: { ...results, attempts } });
    await renderAdminLightningQuizStats();
    document.querySelector('[data-lq-stats-tab="daily"]').click();
    document.querySelector('[data-lightning-quiz-detail="q1"]').click();
    await flush();
    const detail = document.getElementById("admin-lightning-quiz-results-body");
    const overview = detail.querySelector('[data-lq-detail-panel="overview"]');
    const zones = detail.querySelector('[data-lq-detail-panel="zone"]');
    const search = overview.querySelector("[data-lq-overview-search]");
    change(search, "名單", "input");
    expect(overview.querySelectorAll("tbody tr")).toHaveLength(20);
    overview.querySelector('[data-lq-page="next"]').click();
    expect(overview.querySelectorAll("tbody tr")).toHaveLength(2);
    detail.querySelector('[data-lq-detail-tab="zone"]').click();
    expect(zones.hidden).toBe(false);
    expect(overview.hidden).toBe(true);
    zones.querySelector('[data-lq-page="next"]').click();
    expect(zones.querySelector("tbody tr:last-child").textContent).toContain("全教會合計");
    detail.querySelector('[data-lq-detail-tab="overview"]').click();
    expect(search.value).toBe("名單");
    expect(overview.querySelectorAll("tbody tr")).toHaveLength(2);
    overview.querySelector("[data-lq-export]").click();
    expect((await downloads[0].blob.text()).match(/名單 /g)).toHaveLength(22);
    change(search, "其他", "input");
    expect(overview.querySelector("tbody tr").textContent).toContain("其他 0");
  });

  it("moves between weeks; the next button stops at this week", async () => {
    await renderAdminLightningQuizStats();
    await flush();
    const panel = document.querySelector('[data-lq-stats-panel="week"]');
    const thisWeek = db.adminGetLightningQuizWeek.mock.calls[0][0];
    expect(panel.querySelector("[data-lq-week-next]").disabled).toBe(true);

    panel.querySelector("[data-lq-week-prev]").click();
    await flush();
    const prevWeek = db.adminGetLightningQuizWeek.mock.calls[1][0];
    expect(new Date(thisWeek) - new Date(prevWeek)).toBe(7 * 24 * 3600 * 1000);
    expect(panel.querySelector("[data-lq-week-next]").disabled).toBe(false);

    panel.querySelector("[data-lq-week-today]").click();
    await flush();
    expect(db.adminGetLightningQuizWeek.mock.calls[2][0]).toBe(thisWeek);
  });

  it("switches to the 週趨勢 tab and exports the weekly trend CSV even if Chart.js cannot load", async () => {
    await renderAdminLightningQuizStats();
    document.querySelector('[data-lq-stats-tab="trend"]').click();
    await flush();
    await flush();

    const trend = document.querySelector('[data-lq-stats-panel="trend"]');
    expect(trend.classList.contains("hidden")).toBe(false);
    expect(db.adminGetLightningQuizWeeks).toHaveBeenCalledTimes(1);
    expect(trend.querySelector("[data-lq-trend-from]").value).toBe("2026-09-21");
    expect(trend.textContent).toContain("9/21～9/27");
    expect(trend.textContent).toContain("20.0%");
    expect(trend.textContent).toContain("66.7%");

    trend.querySelector("[data-lq-trend-export]").click();
    expect(downloads[0].filename).toMatch(/^雲柱測驗_週趨勢_\d{4}-\d{2}-\d{2}\.csv$/);
    expect(await downloads[0].blob.text()).toContain('"2026-09-21","2","2","10","20.0%","1","2","3","66.7%","5.0"');
  });
});

describe("雲柱測驗 首頁公布前三名（#429）", () => {
  it("lives in 得獎與兌換 with a week picker; the next button stops at this week (#620)", async () => {
    await renderAdminLightningQuizAwards();
    await flush();
    const host = document.getElementById("admin-lightning-quiz-awards-body");
    const thisWeek = db.adminGetLightningQuizWeekRanking.mock.calls[0][0];
    expect(thisWeek).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(db.adminListLightningQuizVouchers).toHaveBeenCalledWith(thisWeek);
    expect(host.querySelector("[data-lq-awards-week-label]").textContent).toContain("本週");
    expect(host.querySelector("[data-lq-awards-week-next]").disabled).toBe(true);
    host.querySelector("[data-lq-awards-week-prev]").click();
    await flush();
    const prevWeek = db.adminGetLightningQuizWeekRanking.mock.calls.at(-1)[0];
    expect(new Date(thisWeek) - new Date(prevWeek)).toBe(7 * 24 * 3600 * 1000);
    expect(db.adminListLightningQuizVouchers).toHaveBeenCalledWith(prevWeek);
    host.querySelector("[data-lq-awards-week-today]").click();
    await flush();
    expect(db.adminGetLightningQuizWeekRanking.mock.calls.at(-1)[0]).toBe(thisWeek);
  });

  const winnersOf = (section, index) => [...section.querySelectorAll(".admin-lq-ranking__day")[index].querySelectorAll(".admin-lq-ranking__row")]
    .map(row => `${row.querySelector(".admin-lq-ranking__rank").textContent}|${row.querySelector(".admin-lq-ranking__name").textContent}`);

  it("lists each day's correct answers fastest first; excluding someone moves the next one up on that day only", async () => {
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const section = document.querySelector("[data-lq-week-ranking]");
    expect(db.adminGetLightningQuizWeekRanking).toHaveBeenCalledWith("2026-09-21");
    expect(section.textContent).toContain("尚未公布。");
    expect(winnersOf(section, 0)).toEqual(["第一名|甲", "第二名|乙", "第三名|丙", "|丁", "|戊"]);

    section.querySelector('[data-lq-ranking-toggle][data-question="q1"][data-user="u1"]').click();
    expect(winnersOf(section, 0)).toEqual(["已排除|甲", "第一名|乙", "第二名|丙", "第三名|丁", "|戊"]);
    // 以題目為單位（#718）：9/23 那題的甲不受影響
    expect(winnersOf(section, 1)).toEqual(["第一名|甲"]);

    // 取消排除就回到原本的名次
    section.querySelector('[data-lq-ranking-toggle][data-question="q1"][data-user="u1"]').click();
    expect(winnersOf(section, 0)[0]).toBe("第一名|甲");
  });

  it("publishes the exclusions per question with the chosen number of days (default 1, limited to 1–7)", async () => {
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const section = document.querySelector("[data-lq-week-ranking]");
    expect(section.querySelector("[data-lq-ranking-days]").value).toBe("1");

    section.querySelector('[data-lq-ranking-toggle][data-question="q1"][data-user="u2"]').click();
    section.querySelector("[data-lq-ranking-days]").value = "8";
    section.querySelector("[data-lq-ranking-publish]").click();
    await flush();
    expect(db.adminPublishLightningQuizWeekRanking).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith("公布天數只能是 1～7 天。");

    section.querySelector("[data-lq-ranking-days]").value = "3";
    section.querySelector("[data-lq-ranking-publish]").click();
    await flush();
    await flush();
    expect(window.showConfirmDialog).toHaveBeenCalled();
    expect(db.adminPublishLightningQuizWeekRanking).toHaveBeenCalledWith(
      "2026-09-21",
      // #718：以題目 id 為 key；一天一題的日子另外帶日期 key（伺服器還沒更新時也排得掉）
      { q1: ["u2"], "2026-09-21": ["u2"], q2: [], "2026-09-23": [] },
      3
    );
  });


  it("keeps the new week's ranking when a previous publication finishes (#819)", async () => {
    let finishPublish;
    db.adminPublishLightningQuizWeekRanking.mockImplementation(() => new Promise(resolve => { finishPublish = resolve; }));
    db.adminGetLightningQuizWeekRanking.mockImplementation(async weekStart => ({
      success: true,
      data: weekStart === "2026-09-21" ? rankingData : {
        ...rankingData, weekStart, days: [{ ...rankingData.days[0], candidates: [{ ...rankingData.days[0].candidates[0], name: "新週候選人" }] }]
      }
    }));
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    const ranking = document.querySelector("[data-lq-week-ranking]");
    ranking.querySelector("[data-lq-ranking-publish]").click();
    await flush();
    document.querySelector("[data-lq-awards-week-next]").click();
    await flush();
    expect(ranking.textContent).toContain("新週候選人");
    finishPublish({ success: true, data: { displayUntil: "2026-09-29" } });
    await flush();
    expect(ranking.textContent).toContain("新週候選人");
    expect(db.adminGetLightningQuizWeekRanking.mock.calls.map(([week]) => week)).toEqual(["2026-09-21", "2026-09-28"]);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("已公布"));
    expect(db.adminListLightningQuizVouchers.mock.calls.filter(([week]) => !week)).toHaveLength(2);
  });

  it.each([false, true])("opens the publication week after correcting an answer (already opened: %s) (#819)", async alreadyOpen => {
    db.adminSetLightningQuizAnswerKey = vi.fn(async () => ({
      success: true, data: { answerChanged: true, weekRankingPublished: true, weekStart: "2026-09-21" }
    }));
    await renderAdminLightningQuizQuestions();
    if (alreadyOpen) {
      await renderAdminLightningQuizAwards({ weekStart: "2026-09-28" });
      document.querySelector('[data-lq-awards-tab="analysis"]').click();
      document.querySelector('[data-lq-tab="awards"]').click();
      expect(document.querySelector('[data-lq-awards-tab="analysis"]').getAttribute("aria-selected")).toBe("true");
    }
    document.querySelector('[data-lq-tab="list"]').click();
    document.querySelector('[data-lq-list-filter="ended"]').click();
    document.querySelector('[data-admin-lightning-quiz-id="lq-ended"]').click();
    document.querySelector('[data-lq-detail-action="correct"]').click();
    const form = document.querySelector("[data-lq-correct-form]");
    form.querySelector('[data-lq-correct-choice][value="0"]').checked = true;
    form.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await flush();
    document.querySelector("[data-lq-correct-republish]").click();
    await flush();
    expect(document.querySelector('[data-lq-awards-tab="week"]').getAttribute("aria-selected")).toBe("true");
    expect(db.adminGetLightningQuizWeekRanking).toHaveBeenLastCalledWith("2026-09-21");
  });

  // #718：同一天兩題各自排除，標題寫第幾題與時段
  it("lists two questions on the same day separately, each with its own exclusions", async () => {
    const twoOnMonday = {
      ...rankingData,
      days: [
        { ...rankingData.days[0], questionNumber: 1, questionCount: 2, riseTimeStart: "11:00", riseTimeEnd: "14:00" },
        { ...rankingData.days[0], questionId: "q3", questionNumber: 2, questionCount: 2, riseTimeStart: "19:00", riseTimeEnd: "22:00" }
      ]
    };
    db.adminGetLightningQuizWeekRanking.mockResolvedValueOnce({ success: true, data: twoOnMonday });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const section = document.querySelector("[data-lq-week-ranking]");
    expect([...section.querySelectorAll(".admin-lq-ranking__day h6")].map(h => h.textContent)).toEqual([
      "9/21（一）・第 1 題（11:00–14:00）",
      "9/21（一）・第 2 題（19:00–22:00）"
    ]);
    section.querySelector('[data-lq-ranking-toggle][data-question="q3"][data-user="u1"]').click();
    expect(winnersOf(section, 0)[0]).toBe("第一名|甲");
    expect(winnersOf(section, 1)[0]).toBe("已排除|甲");
    section.querySelector("[data-lq-ranking-publish]").click();
    await flush();
    await flush();
    // 同一天兩題：不帶日期 key
    expect(db.adminPublishLightningQuizWeekRanking).toHaveBeenCalledWith("2026-09-21", { q1: [], q3: ["u1"] }, 1);
  });

  it("can't publish while a question this week hasn't ended", async () => {
    db.adminGetLightningQuizWeekRanking.mockResolvedValueOnce({ success: true, data: { ...rankingData, allEnded: false } });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const section = document.querySelector("[data-lq-week-ranking]");
    expect(section.querySelector("[data-lq-ranking-publish]").disabled).toBe(true);
    expect(section.textContent).toContain("這週還有題目沒結束，全部結束後才能公布。");
  });

  // 更早公布的週存的是日期 key（#718 以前），照樣帶回來
  it("re-publishing starts from the saved exclusions and can be revoked", async () => {
    db.adminGetLightningQuizWeekRanking.mockResolvedValueOnce({ success: true, data: {
      ...rankingData,
      publication: { excluded: { "2026-09-21": ["u1"] }, displayDays: 2, displayUntil: "2026-09-29", revoked: false, showing: true }
    } });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const section = document.querySelector("[data-lq-week-ranking]");
    expect(section.textContent).toContain("首頁公布中，顯示到 9/29（二） 23:59。");
    expect(winnersOf(section, 0)[0]).toBe("已排除|甲");
    expect(section.querySelector("[data-lq-ranking-days]").value).toBe("2");
    expect(section.querySelector("[data-lq-ranking-publish]").textContent).toBe("重新公布");

    section.querySelector("[data-lq-ranking-revoke]").click();
    await flush();
    await flush();
    expect(db.adminRevokeLightningQuizWeekRanking).toHaveBeenCalledWith("2026-09-21");
  });
});

describe("雲柱測驗 英雄榜兌換券（#445）", () => {
  const vouchers = [
    { id: "v1", code: "ERAJP5", amount: 100, riseDate: "2026-09-21", rank: 1, name: "甲", pastoralZone: "中永和", expiresOn: "2026-10-30", status: "available" },
    { id: "v2", code: "K7M2QX", amount: 100, riseDate: "2026-09-21", rank: 2, name: "乙", pastoralZone: "文山", expiresOn: "2026-10-30", status: "redeemed", redeemedAt: "2026-10-05T06:30:00Z", redeemedVia: "self" },
    { id: "v3", code: "ZZZ222", amount: 100, riseDate: "2026-09-21", rank: 3, name: "丙", pastoralZone: "", expiresOn: "2026-10-30", status: "void" }
  ];

  it("lists this week's vouchers with counts; admin can mark or undo a redemption", async () => {
    db.adminListLightningQuizVouchers.mockResolvedValue({ success: true, data: { vouchers } });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const section = document.querySelector("[data-lq-week-vouchers]");
    expect(db.adminListLightningQuizVouchers).toHaveBeenCalledWith("2026-09-21");
    expect(section.querySelector(".admin-lq-vouchers__summary").textContent.replace(/\s+/g, " ").trim())
      .toBe("發出 2 張 已兌換 1 可使用 1 已過期 0 已作廢 1");
    const rows = [...section.querySelectorAll(".admin-lq-vouchers__row")];
    expect(rows[1].querySelector(".admin-lq-vouchers__note").textContent).toBe("10/5 14:30 兌換・本人確認");
    // 作廢的券不能操作
    expect(rows[2].querySelector("button")).toBeNull();

    section.querySelector('[data-lq-voucher-redeem="v1"]').click();
    await flush();
    await flush();
    expect(db.adminSetLightningQuizVoucherRedeemed).toHaveBeenCalledWith("v1", true);

    section.querySelector('[data-lq-voucher-undo="v2"]').click();
    await flush();
    await flush();
    expect(db.adminSetLightningQuizVoucherRedeemed).toHaveBeenCalledWith("v2", false);
  });

  it("exports the week's vouchers as CSV", async () => {
    db.adminListLightningQuizVouchers.mockResolvedValue({ success: true, data: { vouchers } });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    document.querySelector("[data-lq-vouchers-export]").click();
    const download = downloads[downloads.length - 1];
    expect(download.filename).toBe("雲柱測驗_英雄榜兌換券_2026-09-21.csv");
    expect(await download.blob.text()).toContain('"2026-09-21","第一名","甲","中永和","ERAJP5","100","可使用"');
  });

  it("reloads this week's vouchers and the all-weeks overview after publishing", async () => {
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const calls = withWeek => db.adminListLightningQuizVouchers.mock.calls.filter(([week]) => Boolean(week) === withWeek).length;
    expect([calls(true), calls(false)]).toEqual([1, 1]);
    document.querySelector("[data-lq-week-ranking] [data-lq-ranking-publish]").click();
    await flush();
    await flush();
    expect(db.adminPublishLightningQuizWeekRanking).toHaveBeenCalled();
    expect([calls(true), calls(false)]).toEqual([2, 2]);
    expect(window.showConfirmDialog.mock.calls[0][0].message).toContain("克勞斯 100 元抵用券");
  });
});

describe("雲柱測驗 得獎與兌換（#614）", () => {
  const TODAY = "2026-10-26";
  const allVouchers = [
    { id: "a1", userId: "u1", code: "AAA111", amount: 100, weekStart: "2026-10-12", riseDate: "2026-10-12", rank: 1, name: "甲", pastoralZone: "中永和", expiresOn: "2026-11-10", status: "redeemed", redeemedAt: "2026-10-20T06:30:00Z", redeemedVia: "self" },
    { id: "a2", userId: "u2", code: "AAA222", amount: 100, weekStart: "2026-10-12", riseDate: "2026-10-12", rank: 2, name: "乙", pastoralZone: "文山", expiresOn: "2026-10-30", status: "available" },
    { id: "a3", userId: "u4", code: "AAA333", amount: 100, weekStart: "2026-10-12", riseDate: "2026-10-12", rank: 3, name: "丁", pastoralZone: "文山", expiresOn: "2026-11-10", status: "void" },
    { id: "a4", userId: "u1", code: "BBB111", amount: 100, weekStart: "2026-10-19", riseDate: "2026-10-21", rank: 1, name: "甲", pastoralZone: "中永和", expiresOn: "2026-11-20", status: "available" },
    { id: "a5", userId: "u1", code: "BBB222", amount: 100, weekStart: "2026-10-19", riseDate: "2026-10-19", rank: 3, name: "甲", pastoralZone: "中永和", expiresOn: "2026-10-20", status: "expired" },
    { id: "a6", userId: "u2", code: "BBB333", amount: 100, weekStart: "2026-10-19", riseDate: "2026-10-19", rank: 1, name: "乙", pastoralZone: "文山", expiresOn: "2026-11-01", status: "available" },
    { id: "a7", userId: "u3", code: "BBB444", amount: 100, weekStart: "2026-10-19", riseDate: "2026-10-19", rank: 2, name: "丙", pastoralZone: "", expiresOn: "2026-11-20", status: "redeemed", redeemedAt: "2026-10-22T06:30:00Z", redeemedVia: "admin", redeemedByName: "管理員" }
  ];
  const text = el => el.textContent.replace(/\s+/g, " ").trim();
  const detailCodes = panel => [...panel.querySelectorAll("[data-lq-awards-detail] .admin-lq-vouchers__code")].map(el => el.textContent);
  const firstCells = (panel, selector, count) => [...panel.querySelectorAll(`${selector} tbody tr`)].map(row => [...row.cells].slice(0, count).map(cell => cell.textContent));

  async function openAwards(tab = "vouchers") {
    // 每週統計只拿那週的券；總覽不帶週＝全部週
    db.adminListLightningQuizVouchers.mockImplementation(async weekStart => ({
      success: true,
      data: { today: TODAY, vouchers: weekStart ? [] : allVouchers }
    }));
    await renderAdminLightningQuizAwards({ weekStart: "2026-10-19" });
    await flush();
    // 上面是選的那週（只拿那週的券），下面的跨週總覽不帶週
    expect(db.adminListLightningQuizVouchers).toHaveBeenCalledWith("2026-10-19");
    expect(db.adminListLightningQuizVouchers).toHaveBeenCalledWith();
    if (tab !== "week") document.querySelector(`[data-lq-awards-tab="${tab}"]`).click();
    return document.querySelector("[data-lq-awards-overview]");
  }

  it("loads all weeks when opened: summary, by-week, by-zone, wins per person and the detail list", async () => {
    const panel = await openAwards();
    const summary = text(panel.querySelector('[data-lq-awards-panel="vouchers"] .admin-daily-quiz-metrics'));
    expect(summary).toContain("發出 6 張");
    expect(summary).toContain("已兌換 2 張（33.3%）");
    expect(summary).toContain("可使用 3 張（7 天內到期 2 張）");
    expect(summary).toContain("過期未兌換 1 張");
    expect(summary).toContain("已作廢 1 張");

    expect(firstCells(panel, "[data-lq-awards-weeks]", 6)).toEqual([
      ["10/19～10/25", "4", "1", "2", "1", "25.0%"],
      ["10/12～10/18", "2", "1", "1", "0", "50.0%"]
    ]);
    const zoneRows = firstCells(panel, "[data-lq-awards-zones]", 5);
    expect(zoneRows[0]).toEqual(["中永和", "1", "3", "1", "33.3%"]);
    expect(zoneRows[2]).toEqual(["未分配牧區", "1", "1", "1", "100.0%"]);
    expect(zoneRows[3]).toEqual(["合計", "3", "6", "2", "33.3%"]);

    const winners = panel.querySelector("[data-lq-awards-winners]");
    expect(text(winners)).toContain("得獎 3 次以上 1 人");
    expect(firstCells(panel, "[data-lq-awards-winners]", 3)).toEqual([["甲", "中永和", "3"], ["乙", "文山", "2"], ["丙", "未分配牧區", "1"]]);
    expect(winners.querySelector("tbody tr").cells[7].textContent).toBe("10/12、10/19、10/21");

    // 作廢的預設不列；可使用／已過期的才有勾選框
    expect(detailCodes(panel)).toEqual(["AAA111", "AAA222", "BBB111", "BBB222", "BBB333", "BBB444"]);
    expect(panel.querySelectorAll("[data-lq-awards-select]").length).toBe(4);
    expect(text(panel.querySelector("[data-lq-awards-detail]"))).toContain("有效期限至 10/30（五）・7 天內到期");
    panel.querySelector("[data-lq-awards-show-void]").click();
    expect(detailCodes(panel)).toContain("AAA333");
  });

  it("picking a week filters the report without changing or refetching the publication week", async () => {
    const panel = await openAwards();
    const analysisTab = document.querySelector('[data-lq-awards-tab="analysis"]');
    analysisTab.click();
    const scroll = vi.spyOn(dom.window.HTMLElement.prototype, "scrollIntoView");
    panel.querySelector('[data-lq-awards-week="2026-10-12"]').click();
    await flush();
    expect(panel.querySelector("[data-lq-awards-filter-week]").value).toBe("2026-10-12");
    expect(analysisTab.getAttribute("aria-selected")).toBe("true");
    expect(scroll).not.toHaveBeenCalled();
    expect(db.adminGetLightningQuizWeekRanking.mock.calls).toEqual([["2026-10-19"]]);
    expect(db.adminListLightningQuizVouchers.mock.calls).toEqual([["2026-10-19"], []]);
    expect(panel.querySelector("[data-lq-awards-weeks] tr.is-active").cells[0].textContent).toBe("10/12～10/18");
    expect(detailCodes(panel)).toEqual(["AAA111", "AAA222"]);
    expect(firstCells(panel, "[data-lq-awards-winners]", 1)).toEqual([["甲"], ["乙"]]);
    // 摘要不跟著週
    expect(text(panel.querySelector('[data-lq-awards-panel="vouchers"] .admin-daily-quiz-metrics'))).toContain("發出 6 張");

    panel.querySelector("[data-lq-awards-all-weeks]").click();
    expect(analysisTab.getAttribute("aria-selected")).toBe("true");
    expect(panel.querySelector("[data-lq-awards-filter-week]").value).toBe("");
    const zone = panel.querySelector("[data-lq-awards-zone]");
    zone.value = "文山";
    zone.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    expect(detailCodes(panel)).toEqual(["AAA222", "BBB333"]);
    expect(firstCells(panel, "[data-lq-awards-winners]", 1)).toEqual([["乙"]]);
    // 依牧區摘要不跟著牧區篩選
    expect(panel.querySelectorAll("[data-lq-awards-zones] tbody tr").length).toBe(4);

    const status = panel.querySelector("[data-lq-awards-status]");
    status.value = "available";
    status.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    expect(detailCodes(panel)).toEqual(["AAA222", "BBB333"]);
  });


  it("keeps the shared filters and publication draft when switching award panels (#819)", async () => {
    const panel = await openAwards("week");
    const tabs = [...document.querySelectorAll("[data-lq-awards-tab]")];
    expect(tabs.map(tab => tab.textContent)).toEqual(["每週公布", "兌換券", "得獎分析", "店家帳號"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    const ranking = document.querySelector("[data-lq-week-ranking]");
    const toggle = '[data-lq-ranking-toggle][data-question="q1"][data-user="u1"]';
    ranking.querySelector(toggle).click();
    const displayDays = ranking.querySelector("[data-lq-ranking-days]");
    displayDays.value = "4";

    tabs[1].click();
    expect(panel.hidden).toBe(false);
    const week = panel.querySelector("[data-lq-awards-filter-week]");
    const zone = panel.querySelector("[data-lq-awards-zone]");
    change(week, "2026-10-19");
    change(zone, "中永和");
    expect(detailCodes(panel)).toEqual(["BBB111", "BBB222"]);
    tabs[2].click();
    expect(panel.querySelector("[data-lq-awards-filter-week]")).toBe(week);
    expect(week.value).toBe("2026-10-19");
    expect(zone.value).toBe("中永和");
    expect(firstCells(panel, "[data-lq-awards-winners]", 1)).toEqual([["甲"]]);
    tabs[0].click();
    expect(panel.hidden).toBe(true);
    expect(ranking.querySelector("[data-lq-ranking-days]")).toBe(displayDays);
    expect(displayDays.value).toBe("4");
    expect(ranking.querySelector(toggle).textContent).toContain("取消排除");
    tabs[1].click();
    expect(detailCodes(panel)).toEqual(["BBB111", "BBB222"]);
  });

  const longVouchers = Array.from({ length: 21 }, (_, index) => ({
    ...allVouchers[3], id: "long-" + index, userId: "long-user-" + index,
    code: "CODE-" + index, name: "得獎者 " + index, pastoralZone: "牧區 " + index
  }));

  async function openLongAwards() {
    db.adminListLightningQuizVouchers.mockImplementation(async week => ({
      success: true, data: { today: TODAY, vouchers: week ? [] : longVouchers }
    }));
    await renderAdminLightningQuizAwards();
    document.querySelector('[data-lq-awards-tab="vouchers"]').click();
    return document.querySelector("[data-lq-awards-overview]");
  }

  it("selects eligible vouchers across pages, restores checkbox and keyboard focus, and exports all matching rows (#819)", async () => {
    const panel = await openLongAwards();
    const detail = panel.querySelector("[data-lq-awards-detail]");
    expect(detailCodes(panel)).toHaveLength(20);
    expect(detail.querySelector("nav").textContent).toContain("第 1–20 筆，共 21 筆");
    panel.querySelector("[data-lq-awards-select-all]").click();
    expect(text(panel.querySelector("[data-lq-awards-selected]"))).toBe("已選 21 張（包含其他頁）");
    const next = detail.querySelector('[data-lq-page="next"]');
    next.focus();
    next.click();
    expect(detailCodes(panel)).toEqual(["CODE-20"]);
    expect(detail.querySelector("[data-lq-awards-select]").checked).toBe(true);
    expect(document.activeElement).toBe(detail.querySelector('[data-lq-page="prev"]'));
    panel.querySelector('[data-lq-awards-export="detail"]').click();
    expect((await downloads[0].blob.text()).match(/CODE-/g)).toHaveLength(21);
    change(panel.querySelector("[data-lq-awards-status]"), "available");
    expect(detailCodes(panel)).toHaveLength(20);
    expect(detail.querySelector("[data-lq-awards-select]:checked")).toBeNull();
    expect(text(panel.querySelector("[data-lq-awards-selected]"))).toBe("已選 0 張");
    expect(db.adminListLightningQuizVouchers).toHaveBeenCalledTimes(2);
  });


  it("scrolls to the voucher section on page change only when its start is above the viewport (#819)", async () => {
    const panel = await openLongAwards();
    const detail = panel.querySelector("[data-lq-awards-detail]");
    const section = detail.closest("section");
    const bounds = vi.spyOn(section, "getBoundingClientRect").mockReturnValue({ top: -40 });
    const scroll = vi.spyOn(section, "scrollIntoView");
    const focus = vi.spyOn(dom.window.HTMLElement.prototype, "focus");

    detail.querySelector('[data-lq-page="next"]').click();
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "instant" });
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(detail.querySelector('[data-lq-page="prev"]'));

    bounds.mockReturnValue({ top: 20 });
    detail.querySelector('[data-lq-page="prev"]').click();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(detail.querySelector('[data-lq-page="next"]'));
  });

  it("pages through every winner and pastoral zone with the full total on the last page (#819)", async () => {
    const panel = await openLongAwards();
    document.querySelector('[data-lq-awards-tab="analysis"]').click();
    const winners = panel.querySelector("[data-lq-awards-winners]");
    const zones = panel.querySelector("[data-lq-awards-zones]");
    expect(winners.querySelectorAll("tbody tr")).toHaveLength(20);
    expect(winners.querySelector("[data-lq-awards-people-more]")).toBeNull();
    expect(zones.querySelectorAll("tbody tr")).toHaveLength(21);
    winners.querySelector('[data-lq-page="next"]').click();
    zones.querySelector('[data-lq-page="next"]').click();
    expect(winners.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(zones.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(text(zones.querySelector("tbody tr:last-child"))).toMatch(/合計\s*21\s*21/);
    panel.querySelector('[data-lq-awards-export="winners"]').click();
    panel.querySelector('[data-lq-awards-export="zone"]').click();
    expect((await downloads[0].blob.text()).match(/得獎者 /g)).toHaveLength(21);
    expect((await downloads[1].blob.text()).match(/牧區 /g)).toHaveLength(21);
  });

  it.each(["redeem", "expiry"])("keeps filters and clamps the page after %s reloads fewer matching vouchers (#819)", async operation => {
    const panel = await openLongAwards();
    change(panel.querySelector("[data-lq-awards-filter-week]"), "2026-10-19");
    change(panel.querySelector("[data-lq-awards-status]"), "available");
    panel.querySelector('[data-lq-awards-detail] [data-lq-page="next"]').click();
    const reloaded = longVouchers.filter(voucher => voucher.id !== "long-20").map(voucher =>
      operation === "redeem" && voucher.id === "long-19" ? { ...voucher, status: "redeemed" } : voucher
    );
    db.adminListLightningQuizVouchers.mockImplementation(async week => ({
      success: true, data: { today: TODAY, vouchers: week ? [] : reloaded }
    }));
    panel.querySelector("[data-lq-awards-select-all]").click();
    if (operation === "redeem") {
      panel.querySelector('[data-lq-awards-detail] [data-lq-voucher-redeem="long-20"]').click();
    } else {
      panel.querySelector("[data-lq-awards-expiry]").value = "2026-11-30";
      panel.querySelector("[data-lq-awards-expiry-apply]").click();
    }
    await flush();
    expect(detailCodes(panel)).toHaveLength(operation === "redeem" ? 19 : 20);
    expect(panel.querySelector("[data-lq-awards-detail] nav")).toBeNull();
    expect(panel.querySelector("[data-lq-awards-filter-week]").value).toBe("2026-10-19");
    expect(panel.querySelector("[data-lq-awards-status]").value).toBe("available");
    expect(text(panel.querySelector("[data-lq-awards-selected]"))).toBe(operation === "redeem" ? "已選 19 張" : "已選 0 張");
  });

  it("changes the expiry of the selected vouchers after confirming, then reloads", async () => {
    const panel = await openAwards();
    const apply = panel.querySelector("[data-lq-awards-expiry-apply]");
    const dateInput = panel.querySelector("[data-lq-awards-expiry]");
    expect(apply.disabled).toBe(true);
    expect(dateInput.getAttribute("min")).toBe(TODAY);
    expect(dateInput.getAttribute("max")).toBe("2027-10-26");

    const status = panel.querySelector("[data-lq-awards-status]");
    status.value = "expired";
    status.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    panel.querySelector("[data-lq-awards-select-all]").click();
    expect(text(panel.querySelector("[data-lq-awards-selected]"))).toBe("已選 1 張");
    expect(apply.disabled).toBe(false);

    // 過去的日期不送出
    dateInput.value = "2026-10-25";
    apply.click();
    await flush();
    expect(db.adminSetLightningQuizVouchersExpiry).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith("新的有效期限要在今天到一年內。");

    dateInput.value = "2026-11-30";
    // 跨週總覽（不帶週）重拿一次；上面這週的券也跟著重拿
    const overviewCalls = () => db.adminListLightningQuizVouchers.mock.calls.filter(([week]) => !week).length;
    const calls = overviewCalls();
    apply.click();
    await flush();
    await flush();
    expect(window.showConfirmDialog.mock.calls.at(-1)[0].message).toContain("1 張改成 11/30（一）到期");
    expect(db.adminSetLightningQuizVouchersExpiry).toHaveBeenCalledWith(["a5"], "2026-11-30");
    expect(showToast).toHaveBeenCalledWith("已把 1 張改成 11/30（一）到期。");
    expect(overviewCalls()).toBe(calls + 1);
    expect(db.adminListLightningQuizVouchers.mock.calls.at(-1)).toEqual(["2026-10-19"]);
  });

  it("tells how many were skipped when some were redeemed or voided in the meantime", async () => {
    db.adminSetLightningQuizVouchersExpiry.mockResolvedValueOnce({ success: true, data: { updated: 3, skipped: 1 } });
    const panel = await openAwards();
    panel.querySelector("[data-lq-awards-select-all]").click();
    expect(text(panel.querySelector("[data-lq-awards-selected]"))).toBe("已選 4 張");
    panel.querySelector("[data-lq-awards-expiry]").value = "2026-12-31";
    panel.querySelector("[data-lq-awards-expiry-apply]").click();
    await flush();
    await flush();
    expect(db.adminSetLightningQuizVouchersExpiry).toHaveBeenCalledWith(["a2", "a4", "a5", "a6"], "2026-12-31");
    expect(showToast).toHaveBeenCalledWith("已把 3 張改成 12/31（四）到期；1 張已兌換或作廢，沒有更改。");
  });

  it("changing a filter clears the selection so hidden vouchers are never changed", async () => {
    const panel = await openAwards();
    panel.querySelector('[data-lq-awards-select="a2"]').click();
    expect(text(panel.querySelector("[data-lq-awards-selected]"))).toBe("已選 1 張");
    change(panel.querySelector("[data-lq-awards-filter-week]"), "2026-10-19");
    expect(text(panel.querySelector("[data-lq-awards-selected]"))).toBe("已選 0 張");
    expect(panel.querySelector("[data-lq-awards-expiry-apply]").disabled).toBe(true);
  });

  it("marks a redemption from the detail list and reloads", async () => {
    const panel = await openAwards();
    // 跨週總覽（不帶週）重拿一次；上面這週的券也跟著重拿
    const overviewCalls = () => db.adminListLightningQuizVouchers.mock.calls.filter(([week]) => !week).length;
    const calls = overviewCalls();
    panel.querySelector('[data-lq-awards-detail] [data-lq-voucher-redeem="a2"]').click();
    await flush();
    await flush();
    expect(db.adminSetLightningQuizVoucherRedeemed).toHaveBeenCalledWith("a2", true);
    expect(overviewCalls()).toBe(calls + 1);
    expect(db.adminListLightningQuizVouchers.mock.calls.at(-1)).toEqual(["2026-10-19"]);
  });

  it("exports the by-week, by-zone, per-person and detail tables", async () => {
    const panel = await openAwards("analysis");
    panel.querySelector('[data-lq-awards-week="2026-10-19"]').click();
    for (const kind of ["week", "zone", "winners"]) panel.querySelector(`[data-lq-awards-export="${kind}"]`).click();
    document.querySelector('[data-lq-awards-tab="vouchers"]').click();
    panel.querySelector('[data-lq-awards-export="detail"]').click();
    expect(downloads.map(d => d.filename)).toEqual([
      "雲柱測驗_兌換券依週_2026-10-26.csv",
      "雲柱測驗_兌換券依牧區_2026-10-19週.csv",
      "雲柱測驗_得獎次數_2026-10-19週.csv",
      "雲柱測驗_兌換券明細_2026-10-19週.csv"
    ]);
    expect(await downloads[0].blob.text()).toContain('"2026-10-12","2","1","1","0","50.0%","1"');
    const detail = await downloads[3].blob.text();
    expect(detail).toContain('"週（週一）","日期"');
    expect(detail).toContain('"2026-10-19","2026-10-21","第一名","甲"');
    expect(detail).not.toContain("AAA222");
  });

  it("shows an empty state when no vouchers were issued yet", async () => {
    db.adminListLightningQuizVouchers.mockResolvedValue({ success: true, data: { today: TODAY, vouchers: [] } });
    await renderAdminLightningQuizAwards();
    await flush();
    expect(document.querySelector("[data-lq-awards-overview]").textContent).toContain("還沒有發出任何兌換券");
    expect(document.querySelector("[data-lq-awards-overview]").textContent).toContain("在「每週公布」公布");
  });

  it("the publish screen shows how many times a candidate won before this week", async () => {
    db.adminGetLightningQuizWeekRanking.mockResolvedValueOnce({ success: true, data: {
      ...rankingData,
      days: rankingData.days.map(day => ({ ...day, candidates: day.candidates.map(c => ({ ...c, priorWins: c.userId === "u2" ? 2 : 0 })) }))
    } });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const names = [...document.querySelectorAll("[data-lq-week-ranking] .admin-lq-ranking__day")[0].querySelectorAll(".admin-lq-ranking__name")];
    expect(names[0].querySelector(".admin-lq-ranking__prior")).toBeNull();
    expect(names[1].querySelector(".admin-lq-ranking__prior").textContent).toBe("之前得過 2 次");
  });
});

describe("雲柱測驗 唯讀名單預設排除（#747）", () => {
  const rowsOf = (index) => [...document.querySelectorAll("[data-lq-week-ranking] .admin-lq-ranking__day")[index].querySelectorAll(".admin-lq-ranking__row")];
  const winners = index => rowsOf(index).map(row => `${row.querySelector(".admin-lq-ranking__rank").textContent}|${row.querySelector(".admin-lq-ranking__name").firstChild.textContent}`);

  it("還沒公布：唯讀名單上的人預設排除並標示，管理員可以取消排除，公布時送出最後的名單", async () => {
    db.adminGetLightningQuizWeekRanking.mockResolvedValue({ success: true, data: rankingWithViewers() });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    expect(winners(0)).toEqual(["已排除|甲", "第一名|乙", "已排除|丙", "第二名|丁", "第三名|戊"]);
    expect(winners(1)).toEqual(["已排除|甲"]);
    expect(rowsOf(0)[0].querySelector("[data-lq-ranking-viewer]").textContent).toBe("唯讀名單（自動排除）");
    expect(rowsOf(0)[1].querySelector("[data-lq-ranking-viewer]")).toBeNull();

    // 管理員保留最後決定權：把 9/23 的甲算回來
    const section = document.querySelector("[data-lq-week-ranking]");
    section.querySelector('[data-lq-ranking-toggle][data-question="q2"][data-user="u1"]').click();
    expect(winners(1)).toEqual(["第一名|甲"]);
    section.querySelector("[data-lq-ranking-publish]").click();
    await flush();
    await flush();
    const sent = db.adminPublishLightningQuizWeekRanking.mock.calls[0][1];
    expect(sent.q1.sort()).toEqual(["u1", "u3"]);
    expect(sent.q2).toEqual([]);
  });

  it("重新公布：照上次存的排除名單，不再套預設", async () => {
    db.adminGetLightningQuizWeekRanking.mockResolvedValue({ success: true, data: {
      ...rankingWithViewers(),
      publication: { displayDays: 1, displayUntil: "2026-09-29", excluded: { q1: ["u3"], q2: [] }, revoked: false }
    } });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    expect(winners(0)).toEqual(["第一名|甲", "第二名|乙", "已排除|丙", "第三名|丁", "|戊"]);
    expect(winners(1)).toEqual(["第一名|甲"]);
  });
});

describe("雲柱測驗 後台唯讀名單（#743）：只看結果，沒有寫入與匯出", () => {
  const vouchers = [
    { id: "r1", userId: "u1", code: "RRR111", amount: 100, weekStart: "2026-09-21", riseDate: "2026-09-21", rank: 1, name: "甲", pastoralZone: "中永和", expiresOn: "2099-10-30", status: "available" },
    { id: "r2", userId: "u2", code: "RRR222", amount: 100, weekStart: "2026-09-21", riseDate: "2026-09-21", rank: 2, name: "乙", pastoralZone: "文山", expiresOn: "2099-10-30", status: "redeemed", redeemedAt: "2026-10-05T06:30:00Z", redeemedVia: "self" }
  ];

  beforeEach(async () => {
    // admin.js 讀同一個模組（beforeEach 已 resetModules，這裡拿到的是同一份）
    const { setResultsReadOnly } = await import("../js/modules/admin-results-readonly.mjs");
    setResultsReadOnly(true);
  });

  it("統計：每週統計、作答明細都沒有匯出鈕", async () => {
    await renderAdminLightningQuizStats();
    await flush();
    const panel = document.querySelector('[data-lq-stats-panel="week"]');
    expect(panel.textContent).toContain("1. 王小明");
    expect(panel.querySelector("[data-lq-week-export]")).toBeNull();
    panel.querySelector('[data-lq-week-question="q1"]').click();
    await flush();
    const detail = document.getElementById("admin-lightning-quiz-results-body");
    expect(detail.textContent).toContain("牧區分析");
    expect(detail.querySelector("[data-lq-export]")).toBeNull();
    expect(document.body.classList.contains("admin-results-readonly")).toBe(true);
  });

  it("得獎與兌換：看得到名單與兌換券，沒有排除、公布、撤下、兌換、改期限、匯出、店家帳號", async () => {
    db.adminGetLightningQuizWeekRanking.mockResolvedValue({ success: true, data: { ...rankingData, publication: { displayDays: 1, displayUntil: "2026-09-29", excluded: {}, revoked: false } } });
    db.adminListLightningQuizVouchers.mockImplementation(async () => ({ success: true, data: { today: "2026-10-01", vouchers } }));
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const host = document.getElementById("admin-lightning-quiz-awards-body");
    expect(host.querySelectorAll(".admin-lq-ranking__row").length).toBeGreaterThan(0);
    expect(host.querySelectorAll(".admin-lq-vouchers__row").length).toBeGreaterThan(0);
    for (const selector of [
      "[data-lq-ranking-toggle]", "[data-lq-ranking-publish]", "[data-lq-ranking-revoke]", "[data-lq-ranking-days]",
      "[data-lq-voucher-redeem]", "[data-lq-voucher-undo]",
      "[data-lq-awards-select]", "[data-lq-awards-select-all]", "[data-lq-awards-expiry]", "[data-lq-awards-expiry-apply]",
      "[data-lq-vouchers-export]", "[data-lq-awards-export]", "[data-lq-voucher-merchants]",
      '[data-lq-awards-tab="merchants"]', '[data-lq-awards-panel="merchants"]'
    ]) {
      expect(host.querySelector(selector), selector).toBeNull();
    }
    expect(db.adminPublishLightningQuizWeekRanking).not.toHaveBeenCalled();
    expect(db.adminSetLightningQuizVoucherRedeemed).not.toHaveBeenCalled();
    expect(db.adminSetLightningQuizVouchersExpiry).not.toHaveBeenCalled();
    expect(db.adminListVoucherMerchants).not.toHaveBeenCalled();
  });

  it("題目（#747）：清單看得到接下來的草稿與已結束的題目，詳情只有試作", async () => {
    await renderAdminLightningQuizQuestions();
    await flush();
    const tabs = [...document.querySelectorAll("[data-lq-tab]")].filter(button => !button.classList.contains("hidden")).map(button => button.dataset.lqTab);
    expect(tabs).toEqual(["list", "stats", "awards"]);
    expect(document.querySelector(".admin-lq__header-actions").classList.contains("hidden")).toBe(true);
    const list = document.getElementById("admin-lightning-quiz-list");
    expect(list.textContent).toContain("還沒排程的草稿");
    list.querySelector('[data-lq-list-filter="ended"]').click();
    expect(list.textContent).toContain("已結束的題目");
    list.querySelector('[data-admin-lightning-quiz-id="lq-ended"]').click();
    const sheet = document.getElementById("admin-lightning-quiz-question-sheet-body");
    expect(sheet.textContent).toContain("正解：");
    expect(sheet.textContent).toContain("因為是乙");
    expect([...sheet.querySelectorAll("[data-lq-detail-action]")].map(button => button.dataset.lqDetailAction)).toEqual(["try"]);
    expect(sheet.textContent).not.toContain("題目已鎖定");
  });

  it("題目（#747）：草稿也只有試作；清單空白時不叫人新增", async () => {
    await renderAdminLightningQuizQuestions();
    await flush();
    const list = document.getElementById("admin-lightning-quiz-list");
    list.querySelector('[data-admin-lightning-quiz-id="lq-draft"]').click();
    const sheet = document.getElementById("admin-lightning-quiz-question-sheet-body");
    expect([...sheet.querySelectorAll("[data-lq-detail-action]")].map(button => button.dataset.lqDetailAction)).toEqual(["try"]);
    db.adminListLightningQuizQuestions.mockResolvedValueOnce({ success: true, data: [] });
    await renderAdminLightningQuizQuestions();
    await flush();
    expect(list.textContent).toContain("接下來沒有題目。");
    expect(list.textContent).not.toContain("新增題目");
  });

  it("得獎與兌換：不顯示誰在唯讀名單上，也不套預設排除", async () => {
    db.adminGetLightningQuizWeekRanking.mockResolvedValue({ success: true, data: rankingWithViewers() });
    await renderAdminLightningQuizAwards({ weekStart: "2026-09-21" });
    await flush();
    const host = document.getElementById("admin-lightning-quiz-awards-body");
    expect(host.querySelector("[data-lq-ranking-viewer]")).toBeNull();
    expect(host.textContent).not.toContain("已排除");
  });
});
