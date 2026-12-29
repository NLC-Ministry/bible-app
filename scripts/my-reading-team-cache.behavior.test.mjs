// @vitest-environment jsdom
// #407 切到「團隊」時重複打 4 次 get_my_reading_team：實際載入 plan.js，
// 計算一次切頁打了幾次 db.getMyReadingTeam；團隊異動（reading-team:changed）後要重查。

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const PLAN_ID = "00000000-0000-0000-c026-000000000002";
const OTHER_PLAN_ID = "00000000-0000-0000-c026-000000000003";
const teamContext = {
  teams: [{
    team: { id: "team-3", globalPlanId: PLAN_ID, name: "Team", division: 3, captainId: "me", capacity: 3, memberCount: 1, status: "forming" },
    members: [{ userId: "me", name: "Me", role: "captain", isMe: true, hasJoinedPlan: true, chaptersRead: 0 }]
  }]
};

let db;

beforeAll(async () => {
  globalThis.state = { readerState: {}, activePlans: [], readingLogs: [], currentProfileId: "me" };
  globalThis.escapeHTML = value => String(value ?? "");
  globalThis.showToast = vi.fn();
  globalThis.loader = { show: vi.fn(), hide: vi.fn() };
  globalThis.renderIcon = key => `<i data-test-icon="${key}"></i>`;
  globalThis.hydrateIcons = () => {};
  globalThis.getUserRoleCode = () => "member";
  globalThis.isPlanStarted = () => true;
  globalThis.isPlanExpired = () => false;
  globalThis.calculatePlanProgress = vi.fn();
  globalThis.saveReaderPreferences = vi.fn();
  globalThis.BIBLE_BOOKS = [];
  globalThis.appRouter = { switchTab: vi.fn() };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  window.setDataVersion = vi.fn();
  window.isReadingTeamPlan = () => true;
  document.body.innerHTML = `
    <div id="plan-view">
      <div id="plan-list-subview"></div>
      <div id="plan-detail-subview">
        <div id="subview-plan-schedule"></div>
        <div id="subview-plan-stats">
          <div id="reading-team-registration-inline" class="hidden"></div>
          <div id="stats-personal-section"></div>
          <div id="stats-group-section"></div>
          <div id="stats-team-view-switch"><div id="stats-team-view-tabs"></div></div>
          <div id="reading-team-stats-inline"></div>
        </div>
        <div id="subview-plan-ranking"></div>
        <div id="subview-plan-members"></div>
      </div>
    </div>`;
  db = {
    getMyReadingTeam: vi.fn(),
    joinReadingTeam: vi.fn(),
    joinPresetPlan: vi.fn(),
    getFeatureSetting: vi.fn().mockResolvedValue({ enabled: false })
  };
  globalThis.db = db;
  await import("../js/copy/zh-Hant.js");
  const planModule = await import("../js/modules/plan.js");
  planModule.registerPlanStatsLoader(async () => ({
    populateMembersSelector: () => {},
    renderPlanStatsView: () => document.getElementById("stats-personal-section").classList.remove("hidden")
  }));
  await import("../js/modules/team-registration.js");
});

beforeEach(() => {
  vi.useRealTimers();
  window.dispatchEvent(new CustomEvent("reading-team:changed"));
  document.getElementById("reading-team-dialog")?.remove();
  showToast.mockClear();
  state.activePlans = [];
  state.globalPlans = [];
  state.isSupabaseMode = true;
  state.supabase = {};
  db.getMyReadingTeam.mockReset();
  db.getMyReadingTeam.mockImplementation(async () => ({ success: true, context: teamContext }));
  state.activePlan = { id: PLAN_ID, globalPlanId: PLAN_ID, name: "第二階段", planKind: "church_campaign_stage", days: [] };
});

async function switchToTeamTab() {
  await window.PlanPageController.switchPrimaryView("stats");
}

describe("my reading team lookup while switching plan tabs (#407)", () => {
  it("asks the server at most once per tab switch", async () => {
    await switchToTeamTab();
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(1);
  });

  it("reuses the answer for later switches while it is fresh", async () => {
    await switchToTeamTab();
    await switchToTeamTab();
    await switchToTeamTab();
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(1);
  });

  it("re-asks after the cached answer expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await switchToTeamTab();
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    await switchToTeamTab();
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(2);
  });

  it("re-asks right after the user's team changes", async () => {
    await switchToTeamTab();
    window.dispatchEvent(new CustomEvent("reading-team:changed"));
    await switchToTeamTab();
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(2);
  });

  it("keeps each plan's answer separate", async () => {
    await switchToTeamTab();
    const OTHER = "00000000-0000-0000-c026-000000000003";
    state.activePlan = { ...state.activePlan, id: OTHER, globalPlanId: OTHER };
    await switchToTeamTab();
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(2);
    expect(db.getMyReadingTeam.mock.calls.map(([plan]) => plan.globalPlanId)).toEqual([PLAN_ID, OTHER]);
  });

  it("does not keep a failed lookup", async () => {
    db.getMyReadingTeam.mockImplementation(async () => ({ success: false, message: "boom" }));
    await switchToTeamTab();
    const callsAfterFailure = db.getMyReadingTeam.mock.calls.length;
    db.getMyReadingTeam.mockImplementation(async () => ({ success: true, context: teamContext }));
    await switchToTeamTab();
    expect(db.getMyReadingTeam.mock.calls.length).toBe(callsAfterFailure + 1);
  });

  it("shows a retry in the team tab after one failed lookup", async () => {
    db.getMyReadingTeam.mockResolvedValue({ success: false, message: "暫時無法連線" });
    await switchToTeamTab();
    const entry = document.querySelector("#reading-team-registration-inline");
    expect(entry.classList.contains("hidden")).toBe(false);
    expect(entry.textContent).toContain("重新載入");
    expect(entry.querySelector("form, [data-team-entry-open]")).toBeNull();
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(1);

    db.getMyReadingTeam.mockResolvedValue({ success: true, context: { teams: [] } });
    entry.querySelector("[data-team-retry]").click();
    await vi.waitFor(() => expect(entry.querySelector("form input[name='inviteCode']")).not.toBeNull());
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(2);
    expect(document.getElementById("stats-personal-section").classList.contains("hidden")).toBe(true);
    expect(document.getElementById("stats-group-section").classList.contains("hidden")).toBe(true);
    entry.querySelector("[data-team-entry-open]").click();
    await vi.waitFor(() => expect(document.querySelector("#reading-team-create-form")).not.toBeNull());
    expect(document.querySelector("#reading-team-dialog input[name='inviteCode']")).toBeNull();
  });

  it("offers sign-in if the team lookup reports an expired session", async () => {
    db.getMyReadingTeam.mockResolvedValue({ success: false, authExpired: true });
    globalThis.authLaunch = { startInteractiveAuth: vi.fn() };
    await switchToTeamTab();
    const retry = document.querySelector("#reading-team-registration-inline [data-team-retry]");
    expect(retry.textContent).toBe("重新登入");
    retry.click();
    expect(authLaunch.startInteractiveAuth).toHaveBeenCalledWith({ intent: "login", returnTo: "/", trigger: "button" });
    delete globalThis.authLaunch;
  });

  it("keeps a restored team tab without a team and leaves personal statistics free of the entry", async () => {
    db.getMyReadingTeam.mockResolvedValue({ success: true, context: { teams: [] } });
    state.planActiveSubTab = "stats";
    await window.setPlanState("GROUP");
    const entry = document.querySelector("#reading-team-registration-inline");
    expect(state.planActiveSubTab).toBe("stats");
    expect(entry.classList.contains("hidden")).toBe(false);

    await window.PlanPageController.switchPrimaryView("personal");
    expect(state.planActiveSubTab).toBe("personal");
    expect(entry.classList.contains("hidden")).toBe(true);
    expect(db.getMyReadingTeam).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("ignores a late team lookup after a tab switch (changed plan: %s)", async changePlan => {
    let resolveOldLookup;
    db.getMyReadingTeam.mockImplementationOnce(() => new Promise(resolve => { resolveOldLookup = resolve; }));
    const oldSwitch = switchToTeamTab();
    await vi.waitFor(() => expect(db.getMyReadingTeam).toHaveBeenCalledOnce());

    if (changePlan) state.activePlan = { ...state.activePlan, id: OTHER_PLAN_ID, globalPlanId: OTHER_PLAN_ID };
    const personalSwitch = window.PlanPageController.switchPrimaryView("personal");
    resolveOldLookup({ success: false, message: "舊計畫查詢失敗" });
    await Promise.all([oldSwitch, personalSwitch]);

    expect(state.planActiveSubTab).toBe("personal");
    expect(document.getElementById("reading-team-registration-inline").classList.contains("hidden")).toBe(true);
  });

  it("joins from A's dialog and opens B with the division returned by the RPC", async () => {
    const planA = state.activePlan;
    const planB = { ...planA, id: OTHER_PLAN_ID, globalPlanId: OTHER_PLAN_ID, name: "第三階段" };
    const enrolledB = { ...planB, id: "my-reading-plan" };
    state.activePlans = [planA];
    state.globalPlans = [planB];
    db.getMyReadingTeam.mockImplementation(async plan => ({ success: true, context: {
      teams: plan === planA ? [] : [
        ...teamContext.teams,
        { team: { id: "team-6", name: "同行隊", division: 6, capacity: 6, memberCount: 1 }, members: [] }
      ]
    } }));
    db.joinReadingTeam.mockReset()
      .mockResolvedValueOnce({ success: false, error: { message: "team_invite_not_found" } })
      .mockResolvedValueOnce({ success: true, data: { division: 6, teamId: "team-6" } });
    db.joinPresetPlan.mockImplementation(async () => {
      expect(document.getElementById("reading-team-dialog").classList.contains("hidden")).toBe(true);
      return enrolledB;
    });

    await window.openReadingTeamDialog(planA);
    const input = document.querySelector("#reading-team-dialog input[name='inviteCode']");
    input.value = "CODE";
    input.form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith("已成功加入「第三階段」的「同行隊」團隊！"));
    expect(document.getElementById("reading-team-dialog")).toBeNull();
    expect(db.joinReadingTeam.mock.calls).toEqual([[planA, "CODE"], [planB, "CODE"]]);
    expect(state.activePlan).toBe(enrolledB);
    expect(state.planActiveSubTab).toBe("stats");
    expect(document.querySelector("[data-reading-team-division='6']").getAttribute("aria-selected")).toBe("true");
  });
});
