// @vitest-environment jsdom
// #802：計畫只用 UUID／階段代號辨認，不用名稱；「每週讀經安排」不能存出 0 章。
// 實際載入 db.js／utils.js／plan.js，跑真的載入流程、排程、探索清單與對話框。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ME = "11111111-1111-4111-8111-111111111111";
const MINE = "22222222-2222-4222-8222-222222222222";
const ENROLLED = "33333333-3333-4333-8333-333333333333";
const ok = data => ({ data, error: null });
const total = plan => plan.days.reduce((sum, day) => sum + day.chapters.length, 0);
const booksIn = plan => [...new Set(plan.days.flatMap(day => day.chapters.map(chapter => chapter.book)))];

let planModule;
let stages;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-15T04:00:00Z"));
  globalThis.state = { readerState: {}, activePlans: [], globalPlans: [], readingLogs: [], currentUser: {}, highlights: {}, highlightTimestamps: {} };
  globalThis.auth = { isLoggedIn: () => true };
  globalThis.getRoleDefinition = () => null;
  globalThis.getUserRoleCode = () => "member";
  globalThis.showToast = vi.fn();
  globalThis.escapeHTML = value => String(value ?? "").replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
  globalThis.renderIcon = () => "";
  globalThis.hydrateIcons = () => {};
  await import("../js/copy/zh-Hant.js");
  await import("../js/data/bible_data.js");
  await import("../js/data/church_campaign.js");
  stages = window.createChurchCampaignStageDefinitions();
  globalThis.CHURCH_PLAN_PRESETS = Object.fromEntries(stages.map(stage => [stage.presetKey, { ...stage, campaignDefinition: stage }]));
  await import("../js/utils.js");
  await import("../js/db.js");
  planModule = await import("../js/modules/plan.js");
  globalThis.checkAchievements = async () => {};
}, 60000); // 要載入 db.js 和 plan.js，全量測試機器忙時預設 10 秒不夠

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  localStorage.clear();
  const query = { update: () => query, eq: async () => ok(null) };
  Object.assign(state, {
    isSupabaseMode: true, supabase: { from: () => query }, currentProfileId: ME,
    activePlans: [], activePlan: null, globalPlans: [], readingLogs: [],
    currentUser: { great_region: "測試大區", pastoral_zone: "測試牧區" }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const stageRow = stage => ({
  id: stage.id, name: stage.name, plan_kind: stage.planKind, rules: stage, target_books: stage.books,
  start_date: stage.startDate, end_date: stage.endDate, is_fixed: true, is_hidden: false, published_at: "2026-01-01T00:00:00Z"
});
const personalRow = name => ({
  id: MINE, user_id: ME, name, is_personal: true, global_plan_id: null, preset_key: null, target_books: ["約翰福音"],
  start_date: "2027-01-10", end_date: "2027-01-30", is_fixed: true, current_round: 1, reading_days_per_week: 7, rest_weekdays: []
});
const load = (globalRows, planRows) => window.db._applyLoadedUserData({ id: ME, oidc: true }, {
  globalPlansResult: ok(globalRows), profileResult: ok(null), plansResult: ok(planRows)
}, { skipReadingLogs: true });
const mine = () => state.activePlans.find(plan => plan.id === MINE);
const expectMine = plan => {
  expect(total(plan)).toBe(21);
  expect(booksIn(plan)).toEqual(["約翰福音"]);
  expect(plan).toMatchObject({ startDate: "2027-01-10", endDate: "2027-01-30", target_books: ["約翰福音"] });
  expect(plan.awardName || null).toBeNull();
};

describe("個人計畫和教會階段同名，內容還是自己的", () => {
  it("每個教會階段的名稱：載入、改每週安排、重排都不變", async () => {
    for (const stage of stages) {
      await load(stages.map(stageRow), [personalRow(stage.name)]);
      expectMine(mine());
      const result = await window.db.updateFlexiblePlanSchedule(mine(), { readingDaysPerWeek: 5, restWeekdays: [0, 6] });
      expect(result.success).toBe(true);
      expectMine(mine());
      expect(mine().days.filter(day => day.isRestDay).every(day => day.chapters.length === 0)).toBe(true);
      window.rebuildPlanSchedule(mine());
      expectMine(mine());
    }
  });

  it("和總表、延後大區梯次同名也一樣", async () => {
    const rows = [
      { id: "44444444-4444-4444-8444-444444444444", name: "教會階段規則設定", plan_kind: "church_campaign", rules: null, target_books: [], start_date: "2026-08-01", end_date: "2029-08-31" },
      { id: "55555555-5555-4555-8555-555555555555", name: "第一輪期末賽（桃園）", plan_kind: "church_campaign_stage_cohort", rules: { stageNo: 2, presetKey: "church_r1final_taoyuan_2026_12" }, target_books: ["民數記"], start_date: "2026-12-01", end_date: "2026-12-31" }
    ];
    for (const row of rows) {
      await load(rows, [personalRow(row.name)]);
      expectMine(mine());
    }
  });
});

describe("教會計畫照舊", () => {
  it.each(["preset_key", "global_plan_id"])("報名列只靠 %s 也認得出每個階段，名稱不同也沒關係", async field => {
    for (const stage of stages) {
      const row = { ...personalRow("改過的名稱"), id: ENROLLED, is_personal: false, target_books: [], start_date: stage.startDate, end_date: stage.endDate,
        [field]: field === "preset_key" ? stage.presetKey : stage.id };
      await load(stages.map(stageRow), [row]);
      const plan = state.activePlans[0];
      expect(booksIn(plan)).toEqual(stage.books);
      expect(plan).toMatchObject({ startDate: stage.startDate, endDate: stage.endDate, awardName: stage.awardName });
    }
  });

  it("舊快取只剩 globalPlanId 時，重排仍照教會日程", () => {
    const stage = stages[0];
    const plan = { id: ENROLLED, globalPlanId: stage.id, name: stage.name, startDate: stage.startDate, endDate: stage.endDate, target_books: stage.books };
    window.rebuildPlanSchedule(plan);
    const fresh = window.generatePlanObject("", stage.startDate, stage.endDate, stage.books, stage.presetKey);
    expect(plan.days.map(day => day.chapters.length)).toEqual(fresh.days.map(day => day.chapters.length));
    expect(total(plan)).toBe(50);
  });
});

describe("探索計畫", () => {
  const titles = () => document.getElementById("preset-plans-list").textContent;
  const stage3 = () => stages.find(stage => stage.presetKey === "church_stage_03");

  it("同名個人計畫不會讓教會計畫消失；真的加入了才拿掉", async () => {
    document.body.innerHTML = '<div id="preset-plans-list"></div>';
    await load([stageRow(stage3())], [personalRow(stage3().name)]);
    planModule.renderPresetPlansList();
    expect(titles()).toContain(stage3().name);

    await load([stageRow(stage3())], [{ ...personalRow("x"), id: ENROLLED, is_personal: false, global_plan_id: stage3().id, preset_key: stage3().presetKey }]);
    planModule.renderPresetPlansList();
    expect(titles()).not.toContain(stage3().name);
  });
});

describe("有同名個人計畫時加入教會計畫", () => {
  it("新增一筆教會報名，不會把個人計畫當成已加入的那筆", async () => {
    const stage = stages.find(item => item.presetKey === "church_stage_03");
    await load([stageRow(stage)], [personalRow(stage.name)]);
    // 伺服器照條件回應：個人計畫的 global_plan_id、preset_key 都是 null（資料庫 CHECK），兩個條件都不會命中
    const orConditions = [];
    const inserted = [];
    const query = {
      select: () => query,
      eq: () => query,
      or: async condition => { orConditions.push(condition); return ok([]); },
      insert: payload => { inserted.push(payload); return query; },
      single: async () => ok({ ...inserted[0], id: ENROLLED })
    };
    state.supabase = { from: () => query };
    vi.spyOn(window.db, "getCurrentDbUser").mockResolvedValue({ id: ME });
    vi.spyOn(window.db, "saveLocalUserStats").mockImplementation(() => {});
    globalThis.loader = { show: () => {}, hide: () => {} };
    globalThis.updateDashboardView = () => {};
    globalThis.appRouter = { switchTab: async () => {} };

    const joined = await window.db.joinPresetPlan(stage.presetKey);
    expect(orConditions).toHaveLength(1);
    expect(orConditions[0]).toContain(`global_plan_id.eq.`);
    expect(orConditions[0]).toMatch(/and\(preset_key\.eq\.[^,]*church_stage_03[^,]*,name\.eq\./);
    expect(inserted[0]).toMatchObject({ global_plan_id: stage.id, preset_key: stage.presetKey });
    expect(joined).toMatchObject({ id: ENROLLED, startDate: stage.startDate });
    expect(state.activePlans.map(plan => plan.id)).toEqual([MINE, ENROLLED]);
    expectMine(mine());
  });
});

describe("第三階段拆月：加入 2 月時帶回資料庫搬過來的打卡（#822）", () => {
  it("1 月名下的撒母耳記上改掛到 2 月，遍數、起始時間、進度馬上正確，不會回存成空的", async () => {
    const january = stages.find(item => item.presetKey === "church_stage_03");
    const february = stages.find(item => item.presetKey === "church_stage_03_2027_02");
    const startedAt = "2027-01-01T05:00:00Z";
    await load([stageRow(january), stageRow(february)], []);
    const logs = [1, 2].flatMap(round => Array.from({ length: 31 }, (_, i) => (
      { id: `log-${round}-${i}`, user_id: ME, plan_id: "jan-row", book: "撒母耳記上", chapter: i + 1, round, read_at: startedAt })));
    state.readingLogs = [...logs, { id: "josh", user_id: ME, plan_id: "jan-row", book: "約書亞記", chapter: 1, round: 1, read_at: startedAt }];
    const updates = [];
    let inserted = null;
    state.supabase = {
      from: table => {
        let isInsert = false;
        const query = {
          select: () => query,
          eq: () => query,
          or: async () => ok([]),
          insert: payload => { inserted = payload; isInsert = true; return query; },
          update: payload => { updates.push(payload); return query; },
          single: async () => ok(isInsert ? { ...inserted, id: ENROLLED, current_round: 1 }
            : { id: ENROLLED, current_round: 2, current_round_started_at: startedAt }),
          then: resolve => resolve(ok(table === "reading_logs" ? logs.map(log => ({ ...log, plan_id: ENROLLED })) : null))
        };
        return query;
      }
    };
    vi.spyOn(window.db, "getCurrentDbUser").mockResolvedValue({ id: ME });
    vi.spyOn(window.db, "saveLocalUserStats").mockImplementation(() => {});
    globalThis.loader = { show: () => {}, hide: () => {} };
    globalThis.updateDashboardView = () => {};
    globalThis.appRouter = { switchTab: async () => {} };

    const joined = await window.db.joinPresetPlan(february.presetKey);
    expect(joined).toMatchObject({ id: ENROLLED, currentRound: 2, currentRoundStartedAt: startedAt, progress: 100 });
    expect(state.readingLogs.filter(log => log.plan_id === ENROLLED)).toHaveLength(62);
    expect(state.readingLogs.filter(log => log.plan_id === "jan-row").map(log => log.id)).toEqual(["josh"]);
    expect(updates.every(payload => payload.current_round_started_at === startedAt)).toBe(true);
  });
});

describe.each([["Asia/Taipei", -480], ["America/New_York", 300]])("每週讀經安排的讀經日檢查：%s", (zone, offset) => {
  beforeAll(() => { process.env.TZ = zone; });

  function save(plan, readingDays) {
    const pending = planModule.openFlexibleScheduleDialog(plan, { editing: true });
    document.querySelectorAll(".schedule-weekday-checkbox").forEach(input => { input.checked = !readingDays.includes(Number(input.value)); });
    document.getElementById("flexible-schedule-confirm").click();
    const error = document.getElementById("flexible-schedule-error");
    if (!error) return pending;
    expect(error.textContent).toContain("沒有可用的讀經日");
    return null;
  }
  const chapters = (plan, settings) => total(window.generatePlanObject("我的", plan.startDate, plan.endDate, ["約翰福音"], MINE, plan.isFixed, settings));
  const plan = (startDate, endDate, isFixed = true) => ({ name: "我的", startDate, endDate, isFixed });

  it("測試真的跑在這個時區", () => expect(new Date(2027, 0, 2).getTimezoneOffset()).toBe(offset));

  it.each([
    ["只有週六，只讀週五", plan("2027-01-02", "2027-01-02"), [5], false],
    ["只有週六，只讀週六", plan("2027-01-02", "2027-01-02"), [6], true],
    ["週六到週四，只讀週五", plan("2027-01-02", "2027-01-07"), [5], false],
    ["整整七天，只讀週五", plan("2027-01-02", "2027-01-08"), [5], true],
    // 今天（1/15 週五）不在計畫開始那幾天：以前從今天起算，會接受週一
    ["非固定日期、週三到週五，只讀週一", plan("2027-01-13", "2027-01-15", false), [1], false],
    ["非固定日期、週三到週五，只讀週三", plan("2027-01-13", "2027-01-15", false), [3], true],
    ["非固定日期、今天週五還剩一天，只讀週日", plan("2027-01-13", "2027-01-15", false), [0], false]
  ])("%s", async (_label, target, readingDays, accepted) => {
    const settings = await save(target, readingDays);
    expect(Boolean(settings)).toBe(accepted);
    if (settings) expect(chapters(target, settings)).toBe(21);
  });
});
