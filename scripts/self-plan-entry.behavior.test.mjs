// @vitest-environment jsdom
// #801 自己安排讀經：用真的排程函式、真的首頁渲染驗證驗收條件。
// 時區用紐約：夏令時間結束那天有 25 小時，最容易把章節排到結束日之後。
process.env.TZ = "America/New_York";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSONAL_PLAN_TEMPLATES, helperDraft, resolvePlanDraft, templateDraft } from "../js/data/personal-plan-templates.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = path => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const summary = () => document.getElementById("active-plan-summary");
const selfPlanButton = () => summary().querySelector(".home-self-plan-btn");

let updateDashboardView;

beforeAll(async () => {
  // rAF 也凍結：首頁的延後工作不在這裡測，也不能在 jsdom 拆掉後才觸發（#722）
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "requestAnimationFrame"] });
  vi.setSystemTime(new Date("2026-12-28T04:00:00Z"));
  document.body.innerHTML = '<div id="active-plan-summary"></div>';
  globalThis.state = { currentUser: {}, activePlans: [], globalPlans: [], readingLogs: [], readerState: {} };
  globalThis.appRouter = { switchTab: vi.fn(), currentTab: "dashboard-view" };
  await import("../js/copy/zh-Hant.js");
  await import("../js/data/bible_data.js");
  await import("../js/data/church_campaign.js");
  await import("../js/utils.js");
  globalThis.CHURCH_PLAN_PRESETS ??= {};
  globalThis.getUserRoleCode = () => "member";
  globalThis.canManageHiddenPlans = () => false;
  ({ updateDashboardView } = await import("../js/modules/home.js"));
});

afterAll(() => vi.useRealTimers());

function schedule(draft, startDate) {
  const books = window.BIBLE_BOOKS;
  const plan = resolvePlanDraft(draft, startDate, books);
  const built = window.generatePlanObject("我的計畫", plan.startDate, plan.endDate, draft.books, "plan-uuid", true, {
    readingDaysPerWeek: 7 - draft.restWeekdays.length,
    restWeekdays: draft.restWeekdays,
    planId: "plan-uuid",
    currentRound: 1
  });
  const days = built.days.map(day => ({
    key: `${day.year}-${day.date.replace("/", "-")}`,
    weekday: new Date(day.year, day.month - 1, Number(day.date.split("/")[1])).getDay(),
    count: day.chapters.length
  }));
  return { plan, days, total: days.reduce((sum, day) => sum + day.count, 0) };
}

describe("排程：週末沒有章節、所有章節在結束日前排完", () => {
  it("測試真的跑在有夏令時間的時區", () => {
    expect(new Date(2027, 0, 1).getTimezoneOffset()).not.toBe(new Date(2027, 6, 1).getTimezoneOffset());
  });

  it.each(PERSONAL_PLAN_TEMPLATES.map(template => [template.title, template]))("範本：%s", (_title, template) => {
    const { plan, days, total } = schedule(templateDraft(template, window.BIBLE_BOOKS), "2027-10-25");
    expect(total).toBe(plan.totalChapters);
    expect(days.at(-1).key).toBe(plan.endDate);
    if (template.restWeekdays) expect(days.filter(day => day.count > 0 && [0, 6].includes(day.weekday))).toEqual([]);
  });

  it("小幫手跨夏令時間結束（2027-11-07）：週一到週五讀約翰福音，每天不超過選的章數", () => {
    const { draft } = helperDraft({ books: ["約翰福音"], chaptersPerDay: 3, restWeekdays: [0, 6] });
    const { plan, days, total } = schedule(draft, "2027-11-01");
    expect(plan.endDate).toBe("2027-11-09");
    expect(total).toBe(21);
    expect(days.at(-1).key).toBe("2027-11-09");
    expect(days.filter(day => [0, 6].includes(day.weekday)).every(day => day.count === 0)).toBe(true);
    expect(Math.max(...days.map(day => day.count))).toBe(3);
  });
});

describe("首頁預設計畫：進行中的教會計畫優先", () => {
  const church = { id: "church", startDate: "2026-12-01", endDate: "2027-02-28" };
  const personal = { id: "mine", isPersonal: true, startDate: "2026-12-27", endDate: "2027-01-31" };
  const pick = plans => window.selectMostRecentActivePlan(plans, "2026-12-28")?.id;

  it("今天新建的個人計畫不會把教會計畫擠下來", () => {
    expect(pick([personal, church])).toBe("church");
    expect(pick([church, personal])).toBe("church");
  });

  it("教會計畫已結束或還沒開始時，顯示進行中的個人計畫", () => {
    expect(pick([personal, { ...church, endDate: "2026-12-20" }])).toBe("mine");
    expect(pick([personal, { ...church, startDate: "2027-01-01" }])).toBe("mine");
  });

  it("都是教會計畫（或都是個人計畫）時照舊取開始日最晚的", () => {
    expect(pick([church, { ...church, id: "later", startDate: "2026-12-15" }])).toBe("later");
    expect(pick([personal, { ...personal, id: "older", startDate: "2026-12-10" }])).toBe("mine");
  });
});

describe("首頁入口", () => {
  beforeEach(() => {
    localStorage.clear();
    Object.assign(state, {
      isSupabaseMode: true, ownPlansLoaded: true, activePlan: null, activePlans: [],
      currentProfileId: "p1", membershipStatus: "", currentUser: { name: "測試" }
    });
    appRouter.switchTab.mockClear();
  });

  it("沒有計畫：探索計畫旁邊多一顆，接到共用入口", () => {
    updateDashboardView();
    expect(summary().textContent).toContain("探索計畫");
    // jsdom 的行內 onclick 看不到測試的全域變數，只核對接線；實際點擊在瀏覽器驗證
    expect(selfPlanButton().getAttribute("onclick")).toContain("switchTab('plan-view', { onboardingPlanDestination: 'create-personal' })");
  });

  it("計畫清單還沒載入時不顯示", () => {
    state.ownPlansLoaded = false;
    updateDashboardView();
    expect(selfPlanButton()).toBeNull();
  });

  it("出現「找回計畫」提示時沒有自建入口；按掉提示才出現", () => {
    state.membershipStatus = "member";
    state.currentUser.account_created_at = "2026-12-27T00:00:00Z";
    updateDashboardView();
    expect(summary().querySelector("[data-account-switch-hint]")).not.toBeNull();
    expect(selfPlanButton()).toBeNull();
    summary().querySelector("[data-account-switch-dismiss]").click();
    expect(summary().querySelector("[data-account-switch-hint]")).toBeNull();
    expect(selfPlanButton()).not.toBeNull();
  });

  const showPlan = plan => {
    state.activePlans = [plan];
    state.activePlan = plan;
    updateDashboardView();
  };
  const plan = { id: "church", presetKey: "church", name: "教會計畫", startDate: "2026-11-01", endDate: "2026-11-30", days: [], currentRound: 1 };

  it("計畫已結束：找下一個計畫之外多一個選擇；進行中不顯示", () => {
    showPlan({ ...plan });
    expect(summary().textContent).toContain("找下一個計畫");
    expect(selfPlanButton()).not.toBeNull();
    showPlan({ ...plan, endDate: "2027-01-31" });
    expect(selfPlanButton()).toBeNull();
  });

  it("鍵盤：在卡片裡的按鈕按 Enter 不會被卡片攔走", () => {
    showPlan({ ...plan });
    const onButton = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    selfPlanButton().dispatchEvent(onButton);
    expect(onButton.defaultPrevented).toBe(false);
    expect(appRouter.switchTab).not.toHaveBeenCalled();
  });
});

describe("入口接線", () => {
  it("探索計畫的卡片在清單上面，和＋共用同一個處理", () => {
    const html = read("index.html");
    const container = html.slice(html.indexOf('id="preset-plans-list-container"'));
    expect(container.indexOf('id="btn-personal-plan-entry"')).toBeLessThan(container.indexOf('id="preset-plans-list"'));
    expect(read("js/modules/plan.js")).toContain('["btn-add-personal-plan", "btn-personal-plan-entry"].forEach(id => {');
  });

  it("首頁入口：先過導覽過期檢查才開對話框，而且不等它關閉", () => {
    const app = read("js/app.js");
    const open = app.indexOf("void plan.createPersonalPlanFromDialog();");
    expect(open).toBeGreaterThan(app.indexOf("if (navRenderGuard.isStale(myGen)) return;"));
    expect(app.slice(open - 60, open)).toContain("!navRenderGuard.isStale(myGen)");
  });
});
