import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = path => readFileSync(resolve(path), "utf8");
const migration = read("supabase/migrations/0056_lock_campaign_stages_until_admin_release.sql");
const visibilityMigration = read("supabase/migrations/0057_show_locked_campaign_stages.sql");
const planModule = read("js/modules/plan.js");
// 計畫增刪改卡片（含開放／暫停按鈕）在管理員專用 chunk（#370）。
const planAdminModule = read("js/modules/plan-admin.js");
const db = read("js/db.js") + "\n" + read("js/data/admin-db.mjs");
// 活動定義的本體在伺服器共用的模組（#564），js/data/church_campaign.js 只掛到 window
const campaign = read("supabase/functions/_shared/progress/church-campaign.mjs");
const edgeFunction = read("supabase/functions/nlc-data/index.ts");

describe("campaign stage release control", () => {
  it("locks stages 2 through 10 while keeping stage 1 open", () => {
    expect(migration).toContain("WHEN id = '00000000-0000-0000-c026-000000000001'::UUID THEN FALSE");
    expect(migration).toContain("ELSE TRUE");
    expect(campaign).toContain("isHidden: Number(stage.stageNo) > 1");
  });

  it("preserves the administrator visibility choice when campaign rules are republished", () => {
    expect(migration).toContain("stage_no <> 1");
    expect(migration).toContain("Deliberately preserve global_plans.is_hidden");
    const conflictUpdate = migration.match(/ON CONFLICT \(id\) DO UPDATE SET[\s\S]*?published_at = EXCLUDED\.published_at;/)?.[0] || "";
    expect(conflictUpdate).not.toMatch(/is_hidden\s*=/);
  });

  it("blocks hidden-stage enrollment and team registration in the database", () => {
    expect(migration).toContain("campaign_stage_not_open");
    expect(migration).toContain("trg_reading_plan_stage_open");
    expect(migration).toContain("trg_reading_log_stage_open");
    expect(migration).toContain("trg_reading_team_stage_open");
    expect(migration).toContain("trg_reading_team_member_stage_open");
  });

  it("shows an administrator release button and verifies persistence", () => {
    expect(planAdminModule).toContain("admin-toggle-hidden-plan-btn");
    expect(planAdminModule).toContain("開放給使用者");
    expect(planAdminModule).toContain("暫停開放");
    expect(db).toContain('.select("id, is_hidden")');
    expect(db).toContain("Global plan visibility update was not verified");
  });

  it("also shows the release button on region cohorts, from any source stage (#632)", () => {
    // 延後梯次預設先隱藏，以前列表只給正式階段 2–10 開放按鈕，梯次就沒有地方可以開放
    expect(planAdminModule).toContain("const isRegionCohort = isCampaignStageKind(plan) && !isCampaignStage;");
    expect(planAdminModule).toContain("const canToggleVisibility = isRegionCohort || (isCampaignStage && campaignStageNo >= 2 && campaignStageNo <= 10);");
    expect(planAdminModule).toMatch(/\$\{isCampaignStage \|\| isRegionCohort \? `<span class="admin-plan-visibility-state"/);
    expect(planAdminModule).toMatch(/\$\{canToggleVisibility \? `<button class="secondary-btn admin-toggle-hidden-plan-btn"/);
  });

  it("keeps locked campaign stages out of the member explore list and without enrollment actions", () => {
    expect(visibilityMigration).toContain("plan_kind = 'church_campaign_stage'");
    expect(edgeFunction).toContain('query.or("is_hidden.eq.false,plan_kind.eq.church_campaign_stage")');
    expect(planModule).toContain("missingCampaignStages");
    // #372：鎖住的階段（含 discoverWhenLocked 的月度期末賽）會友端不再顯示，
    // 誰看得到由 getExplorePlanVisibility 決定（行為測試見 explore-plan-visibility.test.mjs）。
    expect(planModule).toContain("const exploreVisibility = getExplorePlanVisibility({");
    expect(planModule).toContain("lockedStage: window.isCampaignStageLocked(plan)");
    expect(planModule).toContain("discoverableWhileLocked: window.isCampaignStageDiscoverableWhileLocked(plan)");
    expect(planModule).toContain("if (!exploreVisibility.visible) return false;");
    expect(planModule).toContain("const isLockedStage = window.isCampaignStageLocked(plan)");
    // 鎖住的教會階段在探索清單卡片不顯示任何動作。
    // 「不能加入」現在含三種：鎖住的階段、延後大區梯次但使用者未設定牧區、
    // 2026-10-01 起的階段但使用者未設定牧區。最後一種是唯一「補資料就能繼續」
    // 的狀況，卡片會給一顆前往會員中心的按鈕（showPastoralZoneCta），不是像
    // 前兩種一樣完全沒有動作、只能點卡片開詳情視窗。
    expect(planModule).toContain("const isJoinBlocked = isLockedStage || needsRegionSetup || needsPastoralZoneSetup");
    expect(planModule).toContain("actions: showPastoralZoneCta");
    expect(planModule).toContain(": isJoinBlocked");
    expect(planModule).toContain("if (isJoinBlocked) {");
    expect(planModule).toContain("openPlanDetailsDialog(plan);");
    expect(planModule).toContain('icon: "lock"');
  });
});