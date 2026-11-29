// #729：雲柱每週匯出到 Google 試算表。測排版（sheet-layout.mjs：一天一張＋週彙總一張）、名次規則和後台一致，
// 以及 Edge Function handler（假的資料庫與 Apps Script）：密鑰守門、沒接試算表就不讀資料、寫入失敗回 502。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTEMPT_HEADERS,
  buildWeekSheets,
  daySheetName,
  formatQuizDay,
  formatRatio,
  rankAttempts,
  rankWeekMembers,
  sheetText,
  summarySheetName
} from "../supabase/functions/lightning-quiz-sheet-export/sheet-layout.mjs";
import {
  buildWeekLeaderboard,
  rankAttempts as adminRankAttempts
} from "../js/modules/lightning-quiz-analytics.mjs";

vi.mock("https://esm.sh/@supabase/supabase-js@2", () => ({
  createClient: () => globalThis.__lqSheetFakeClient
}));

const person = (userId, name, extra = {}) => ({
  userId, name, greatRegion: "大區 A", pastoralZone: "牧區 A-1", smallGroup: "小組 1", ...extra
});

const WEEK = {
  weekStart: "2026-11-23",
  weekEnd: "2026-11-29",
  questions: [
    {
      questionId: "q-mon", riseDate: "2026-11-23", riseTimeStart: "11:00", riseTimeEnd: "14:00",
      questionNumber: 1, questionCount: 1, ended: true,
      planCount: 617, planSubmitted: 3, planCorrect: 2,
      attempts: [
        { ...person("u1", "王小明"), status: "correct", elapsedMs: 3000, completedAt: "2026-11-23T03:00:05Z" },
        { ...person("u2", "=HYPERLINK(\"x\")"), status: "correct", elapsedMs: 3000, completedAt: "2026-11-23T03:01:00Z" },
        { ...person("u3", "李大華", { pastoralZone: "" }), status: "correct", elapsedMs: 4567, completedAt: "2026-11-23T03:02:00Z" },
        { ...person("u4", "陳一"), status: "wrong", elapsedMs: 1000, completedAt: "2026-11-23T03:03:00Z" },
        { ...person("u5", "林二"), status: "in_progress", elapsedMs: null, completedAt: null }
      ]
    },
    {
      questionId: "q-wed-1", riseDate: "2026-11-25", riseTimeStart: "11:00", riseTimeEnd: "14:00",
      questionNumber: 1, questionCount: 2, ended: true, planCount: 617, planSubmitted: 0, planCorrect: 0, attempts: []
    },
    {
      questionId: "q-wed-2", riseDate: "2026-11-25", riseTimeStart: "12:00", riseTimeEnd: "14:00",
      questionNumber: 2, questionCount: 2, ended: false, planCount: 617, planSubmitted: 1, planCorrect: 1,
      attempts: [{ ...person("u1", "王小明"), status: "correct", elapsedMs: 2000, completedAt: "2026-11-25T04:00:00Z" }]
    }
  ],
  members: [
    { ...person("u1", "王小明"), answered: 2, correct: 2, correctElapsedMs: 5000 },
    { ...person("u2", "=HYPERLINK(\"x\")"), answered: 1, correct: 1, correctElapsedMs: 3000 },
    { ...person("u3", "李大華"), answered: 1, correct: 1, correctElapsedMs: 3000 },
    { ...person("u4", "陳一"), answered: 1, correct: 0, correctElapsedMs: 0 }
  ],
  plan: { count: 620, participants: 3, answered: 4, correct: 3 }
};

const EXPORTED_AT = new Date("2026-11-27T13:00:00Z");

describe("排版：一天一張＋週彙總一張", () => {
  const sheets = buildWeekSheets(WEEK, EXPORTED_AT);
  const byName = Object.fromEntries(sheets.map(sheet => [sheet.sheetName, sheet]));
  const titleRow = (sheet, text) => sheet.rows.findIndex(row => String(row[0] ?? "").startsWith(text));

  it("由左到右：週彙總、最後一天…第一天（新的在最前面）；名稱固定，重跑寫回同一張", () => {
    expect(sheets.map(sheet => sheet.sheetName)).toEqual([
      "週彙總 2026-11-23～11-29", "2026-11-25（三）", "2026-11-23（一）"
    ]);
    expect(summarySheetName("2026-12-28", "2027-01-03")).toBe("週彙總 2026-12-28～01-03");
    expect(daySheetName("2026-11-27")).toBe("2026-11-27（五）");
  });

  it("每天一張：開頭是標題與台北時間的匯出時間，題目由上往下", () => {
    const mon = byName["2026-11-23（一）"];
    // 右上角照維護者原本的表：參與計畫人數、參與率、答對率（只算有報名全教會計畫的人）
    expect(mon.rows[0]).toEqual([
      "雲柱測驗 2026-11-23（一）", "", "", "",
      "參與計畫人數", 617, "參與率", "3 / 617 = 0%", "答對率", "2 / 3 = 67%"
    ]);
    expect(mon.rows[1][0]).toContain("匯出時間：2026-11-27 21:00:00");
    expect(mon.rows[2][4]).toContain("只算有報名全教會計畫");
    const title = titleRow(mon, "11/23（一）");
    expect(mon.rows[title][0]).toBe("11/23（一） 11:00–14:00　作答 4 人、答對 3 人");
    expect(mon.rows[title + 1]).toEqual(ATTEMPT_HEADERS);
    expect(mon.rows[title + 2]).toEqual([1, "王小明", "大區 A", "牧區 A-1", "小組 1", "答對", 3, "2026-11-23 11:00:05"]);
    // 同秒並列、公式字首被中和、沒牧區顯示未分配
    expect(mon.rows[title + 3].slice(0, 2)).toEqual([1, "'=HYPERLINK(\"x\")"]);
    expect(mon.rows[title + 4].slice(0, 4)).toEqual([3, "李大華", "大區 A", "未分配牧區"]);
    expect(mon.rows[title + 4][6]).toBe(4.6);
    expect(mon.rows[title + 5]).toEqual(["", "陳一", "大區 A", "牧區 A-1", "小組 1", "答錯", 1, "2026-11-23 11:03:00"]);
    expect(mon.rows[title + 6]).toEqual(["", "林二", "大區 A", "牧區 A-1", "小組 1", "未完成", "", ""]);
    expect(mon.rows).toHaveLength(title + 7);
    expect(mon.boldRows).toEqual([0, title, title + 1]);
  });

  it("同一天多題放同一張、標第幾題、中間空一列；沒人作答寫明；時段還沒結束要註記", () => {
    const wed = byName["2026-11-25（三）"];
    // 多題：最上面只放參與計畫人數，各題的參與率／答對率放在題目標題列的 G～J
    expect(wed.rows[0].slice(4)).toEqual(["參與計畫人數", 617]);
    const first = titleRow(wed, "11/25（三） 11:00");
    const second = titleRow(wed, "11/25（三） 12:00");
    expect(wed.rows[first][0]).toContain("第 1／2 題");
    expect(wed.rows[first + 2]).toEqual(["（沒有人作答）"]);
    expect(wed.rows[first + 3]).toEqual([]);
    expect(second).toBe(first + 4);
    expect(wed.rows[second][0]).toContain("第 2／2 題");
    expect(wed.rows[second][0]).toContain("時段還沒結束");
    expect(wed.rows[first].slice(6)).toEqual(["參與率", "0 / 617 = 0%", "答對率", "—"]);
    expect(wed.rows[second].slice(6)).toEqual(["參與率", "1 / 617 = 0%", "答對率", "1 / 1 = 100%"]);
  });

  it("週彙總：答對多的在前、同分比總用時、完全一樣並列，沒答對沒有名次", () => {
    const summary = byName["週彙總 2026-11-23～11-29"];
    expect(summary.rows[0]).toEqual([
      "雲柱測驗週彙總 2026-11-23～2026-11-29（共 3 題）", "", "", "",
      "參與計畫人數", 620, "參與率", "3 / 620 = 0%", "答對率", "3 / 4 = 75%"
    ]);
    const header = titleRow(summary, "名次");
    expect(summary.rows[header]).toEqual(["名次", "姓名", "大區", "牧區", "小組", "送出題數", "答對題數", "答對總用時（秒）"]);
    expect(summary.rows.slice(header + 1).map(row => [row[0], row[1], row[5], row[6], row[7]])).toEqual([
      [1, "王小明", 2, 2, 5],
      [2, "'=HYPERLINK(\"x\")", 1, 1, 3],
      [2, "李大華", 1, 1, 3],
      ["", "陳一", 1, 0, ""]
    ]);
    expect(summary.boldRows).toEqual([0, header]);
  });

  it("沒有題目的週只有週彙總一張", () => {
    const empty = buildWeekSheets({ weekStart: "2026-12-28", weekEnd: "2027-01-03", questions: [], members: [] }, EXPORTED_AT);
    expect(empty.map(sheet => sheet.sheetName)).toEqual(["週彙總 2026-12-28～01-03"]);
    expect(empty[0].rows.map(row => row[0])).toEqual(expect.arrayContaining([
      "這週沒有已排程的題目", "（這週沒有人送出作答）"
    ]));
  });

  it("小工具", () => {
    expect(formatQuizDay("2026-11-27")).toBe("11/27（五）");
    expect(sheetText("+886")).toBe("'+886");
    expect(sheetText("王")).toBe("王");
    expect(sheetText(null)).toBe("");
    expect(formatRatio(35, 617)).toBe("35 / 617 = 6%");
    expect(formatRatio(20, 35)).toBe("20 / 35 = 57%");
    expect(formatRatio(0, 0)).toBe("—");
  });
});

describe("名次規則和後台一致（改一邊另一邊要跟著改）", () => {
  it("單題名次＝ rankAttempts", () => {
    const attempts = WEEK.questions[0].attempts;
    expect(rankAttempts(attempts).map(a => a.rank)).toEqual(adminRankAttempts(attempts).map(a => a.rank));
  });

  it("週名次＝ buildWeekLeaderboard（沒答對的不上榜）", () => {
    const ours = rankWeekMembers(WEEK.members).filter(m => m.rank !== null).map(m => [m.userId, m.rank]);
    const admin = buildWeekLeaderboard(WEEK, Number.MAX_SAFE_INTEGER).map(m => [m.userId, m.rank]);
    expect(ours).toEqual(admin);
  });
});

describe("Edge Function handler", () => {
  const SECRET = "cron-secret";
  const HOOK = "https://script.test/exec";
  const HOOK_SECRET = "sheet-secret";
  let handler;
  let rpcCalls;
  let fetchMock;
  const env = {};

  beforeAll(async () => {
    globalThis.Deno = {
      env: { get: key => env[key] },
      serve: fn => { handler = fn; }
    };
    await import("../supabase/functions/lightning-quiz-sheet-export/index.ts");
  });

  afterAll(() => {
    delete globalThis.Deno;
    delete globalThis.__lqSheetFakeClient;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    Object.assign(env, {
      LIGHTNING_QUIZ_SHEET_EXPORT_SECRET: SECRET,
      SUPABASE_URL: "https://db.test",
      SUPABASE_SERVICE_ROLE_KEY: "service",
      LIGHTNING_QUIZ_SHEET_WEBHOOK_URL: HOOK,
      LIGHTNING_QUIZ_SHEET_WEBHOOK_SECRET: HOOK_SECRET
    });
    rpcCalls = [];
    globalThis.__lqSheetFakeClient = {
      rpc: async (name, args) => {
        rpcCalls.push([name, args]);
        return { data: WEEK, error: null };
      }
    };
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, rows: 10 })));
    vi.stubGlobal("fetch", fetchMock);
  });

  const call = (body = {}, secret = SECRET) => handler(new Request("https://fn.test", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(secret ? { "x-cron-secret": secret } : {}) },
    body: JSON.stringify(body)
  }));

  it("密鑰不對就拒絕，也不讀資料", async () => {
    const res = await call({}, "wrong");
    expect(res.status).toBe(401);
    expect(rpcCalls).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("沒接試算表（例如 staging）就不讀資料、不寫入", async () => {
    delete env.LIGHTNING_QUIZ_SHEET_WEBHOOK_URL;
    const res = await call();
    expect(await res.json()).toEqual({ ok: true, export: "not_configured" });
    expect(rpcCalls).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("讀這週的資料、排好版連同密鑰交給 Apps Script", async () => {
    const res = await call();
    expect(await res.json()).toEqual({
      ok: true, export: "written", questions: 3,
      sheetNames: ["週彙總 2026-11-23～11-29", "2026-11-25（三）", "2026-11-23（一）"]
    });
    expect(rpcCalls).toEqual([["lightning_quiz_week_sheet_export", { p_week_start: null }]]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(HOOK);
    const sent = JSON.parse(init.body);
    expect(sent.secret).toBe(HOOK_SECRET);
    expect(sent.sheets.map(sheet => sheet.sheetName)).toEqual(["週彙總 2026-11-23～11-29", "2026-11-25（三）", "2026-11-23（一）"]);
    expect(sent.sheets[2].rows[0][0]).toBe("雲柱測驗 2026-11-23（一）");
    expect(sent.sheets.every(sheet => Array.isArray(sheet.boldRows))).toBe(true);
  });

  it("可以指定補跑某一週；日期格式不對就擋下", async () => {
    await call({ weekStart: "2026-11-16" });
    expect(rpcCalls).toEqual([["lightning_quiz_week_sheet_export", { p_week_start: "2026-11-16" }]]);
    const bad = await call({ weekStart: "11/16" });
    expect(bad.status).toBe(400);
  });

  it("Apps Script 回錯誤（即使 HTTP 200）就回 502，回應不帶網址或密鑰", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "unauthorized" })));
    const res = await call();
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(HOOK);
    expect(text).not.toContain(HOOK_SECRET);
  });
});
