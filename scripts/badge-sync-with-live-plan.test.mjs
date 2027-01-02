import { describe, expect, it, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { isCampaignStageKind } from "../js/data/campaign-stage-kinds.mjs";
import * as planGroups from "../js/data/plan-groups.mjs";
import { digestChapterKeys } from "../js/data/reading-log-scope.mjs";
import { expandPlanBooksToChapters } from "../supabase/functions/_shared/progress/plan-schedule.mjs";
import { BIBLE_BOOK_CHAPTERS } from "../supabase/functions/_shared/progress/bible-chapters.mjs";

const utilsSource = readFileSync(new URL("../js/utils.js", import.meta.url), "utf8");

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  if (start === -1) throw new Error(`Could not find ${signature}`);
  const end = source.indexOf("\n}", start) + 2;
  return source.slice(start, end);
}

function extractRange(source, fromSig, toSig) {
  const start = source.indexOf(fromSig);
  const end = source.indexOf("\n}", source.indexOf(toSig)) + 2;
  if (start === -1 || end <= 1) throw new Error(`Could not slice ${fromSig}..${toSig}`);
  return source.slice(start, end);
}

// getCampaignStageCompletedRounds now leans on the helper fns declared just above it
// (鐵獎分組的純函式從 js/data/plan-groups.mjs 注入，#639).
const getCampaignStageCompletedRoundsSrc = extractRange(
  utilsSource,
  "function findActivePlanByKey",
  "function getCampaignStageCompletedRounds"
);

describe("badge unlock state stays synced with the live reading plan", () => {
  let store;
  let localStorage;
  let state;
  let getCampaignStageCompletedRounds;
  let getPlanAutoAwardStatus;

  beforeEach(() => {
    store = new Map();
    localStorage = {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key)
    };
    state = { activePlans: [] };
    // eslint-disable-next-line no-new-func
    ({ getCampaignStageCompletedRounds, getPlanAutoAwardStatus } = new Function(
      "state",
      "localStorage",
      "isCampaignStageKind",
      "window",
      "computeIronGroupStatus",
      "getIronAwardGroups",
      "pickGoverningIronGroup",
      "presetKeyForPlanId",
      "computeAutoAwardStatuses",
      "autoAwardRoundsCacheKey",
      "countCompletedRounds",
      "findAwardGroupForPlan",
      "getAutoAwardGroups",
      "digestChapterKeys",
      "expandPlanBooksToChapters",
      "ownBadgeStorage",
      `${getCampaignStageCompletedRoundsSrc}\nreturn { getCampaignStageCompletedRounds, getPlanAutoAwardStatus };`
    )(state, localStorage, isCampaignStageKind, {
      CHURCH_PLAN_PRESETS: {
        church_r1final_2026_09: {}, church_r1final_2026_10: {},
        church_r1final_2026_11: {}, church_r1final_2026_12: {}
      },
      BIBLE_BOOKS: BIBLE_BOOK_CHAPTERS
    }, planGroups.computeIronGroupStatus, planGroups.getIronAwardGroups,
    planGroups.pickGoverningIronGroup, planGroups.presetKeyForPlanId, planGroups.computeAutoAwardStatuses, planGroups.autoAwardRoundsCacheKey,
    planGroups.countCompletedRounds, planGroups.findAwardGroupForPlan, planGroups.getAutoAwardGroups,
    digestChapterKeys, expandPlanBooksToChapters, () => localStorage));
  });

  it("ignores a stale localStorage value when the plan is genuinely still on round 1", () => {
    // Regression for: badge showed as unlocked (2 rounds) from an earlier
    // testing session, even though the user's real, current plan hadn't
    // finished round 1 yet.
    localStorage.setItem("church_stage_completed_rounds_1", "2");
    state.activePlans = [{
      planKind: "church_campaign_stage",
      stageNo: 1,
      currentRound: 1,
      progress: 40
    }];

    expect(getCampaignStageCompletedRounds(1)).toBe(0);
  });

  it("self-heals the stale localStorage value to match the live plan", () => {
    localStorage.setItem("church_stage_completed_rounds_1", "2");
    state.activePlans = [{
      planKind: "church_campaign_stage",
      stageNo: 1,
      currentRound: 1,
      progress: 0
    }];

    getCampaignStageCompletedRounds(1);

    expect(localStorage.getItem("church_stage_completed_rounds_1")).toBe("0");
  });

  it("still reports completed rounds while genuinely in progress on a later round", () => {
    state.activePlans = [{
      planKind: "church_campaign_stage",
      stageNo: 1,
      currentRound: 3,
      progress: 50
    }];

    expect(getCampaignStageCompletedRounds(1)).toBe(2);
  });

  it("falls back to the persisted value only when there is no active plan for that stage", () => {
    // A stage that has genuinely rotated out of state.activePlans (e.g. an
    // older, already-fully-completed campaign stage) must keep its earned
    // badge instead of losing it just because it's no longer loaded.
    localStorage.setItem("church_stage_completed_rounds_1", "3");
    state.activePlans = [];

    expect(getCampaignStageCompletedRounds(1)).toBe(3);
  });

  it("does not confuse plans belonging to a different stage number", () => {
    // stage 4 有 live 計畫（round 2 / 100% → 完成 2 遍）；stage 5 沒 live、有 stale 快取 "5"
    localStorage.setItem("church_stage_completed_rounds_5", "5");
    state.activePlans = [{
      planKind: "church_campaign_stage",
      stageNo: 4,
      currentRound: 2,
      progress: 100
    }];
    expect(getCampaignStageCompletedRounds(4)).toBe(2);   // 讀自己的 live，不吃 stage 5 快取
    expect(getCampaignStageCompletedRounds(5)).toBe(5);   // 沒 live → fallback 自己的快取
  });

  it("第一輪期末賽鐵獎：合成前一律 0；合成後讀 iron_tier，只升不降", () => {
    const mf = (key, currentRound, progress) => ({ presetKey: key, currentRound, progress, planKind: "church_campaign_stage", stageNo: 2 });
    // 四卷都完成第一遍，但使用者「還沒按合成」 → 鐵獎徽章等效等級 = 0
    state.activePlans = [
      mf("church_r1final_2026_09", 1, 100), mf("church_r1final_2026_10", 1, 100),
      mf("church_r1final_2026_11", 1, 100), mf("church_r1final_2026_12", 1, 100)
    ];
    expect(getCampaignStageCompletedRounds(2)).toBe(0);

    // 使用者按了合成、凍結成 ★3（tier 3）
    localStorage.setItem("church_r1final_synthesized", "1");
    localStorage.setItem("church_r1final_iron_tier", "3");
    expect(getCampaignStageCompletedRounds(2)).toBe(3);

    // 合成後計畫輪替出 activePlans，等級也不會往下掉
    state.activePlans = [];
    expect(getCampaignStageCompletedRounds(2)).toBe(3);
  });

  describe("銅獎：三個月都完成才自動點亮（#822）", () => {
    const JAN = "00000000-0000-0000-c026-000000000003";
    const FEB = "00000000-0000-0000-c126-000000202702";
    const MAR = "00000000-0000-0000-c126-000000202703";
    const month = (globalPlanId, presetKey, currentRound, progress, planKind = "church_campaign_stage") =>
      ({ id: `row-${globalPlanId}`, globalPlanId, presetKey, currentRound, progress, planKind, stageNo: 3 });
    const jan = (round = 1, progress = 100) => month(JAN, "church_stage_03", round, progress);
    const feb = (round = 1, progress = 100) => month(FEB, "church_stage_03_2027_02", round, progress);
    const mar = (round = 1, progress = 100) => month(MAR, "church_stage_03_2027_03", round, progress);

    it("只讀完 1 月（就算讀了三遍）沒有銅獎，顯示 1/3 個月；舊的快取也不算數", () => {
      localStorage.setItem("church_stage_completed_rounds_3", "3");
      state.activePlans = [jan(3)];
      expect(getCampaignStageCompletedRounds(3)).toBe(0);
      expect(getPlanAutoAwardStatus(jan())).toMatchObject({ collected: 1, total: 3, earned: false });
    });

    it("三個月都完成：遍數＝最少的那個月", () => {
      state.activePlans = [jan(3), feb(2), mar(3, 40)];
      expect(getCampaignStageCompletedRounds(3)).toBe(2);
      expect(getPlanAutoAwardStatus(feb())).toMatchObject({ collected: 3, earned: true });
    });

    it("資料庫還沒有銅獎分組時用內建分組，不會退回單張完成就發", () => {
      state.planGroups = planGroups.DEFAULT_PLAN_GROUPS.filter(group => group.key !== "r2warmup_church");
      state.activePlans = [jan()];
      expect(getCampaignStageCompletedRounds(3)).toBe(0);
    });

    it("計畫不在清單上時用記住的遍數；換另一個帳號登入不會拿到前一個人的銅獎", () => {
      state.currentProfileId = "member-a";
      state.activePlans = [jan(), feb(), mar()];
      expect(getCampaignStageCompletedRounds(3)).toBe(1);
      state.activePlans = [];
      expect(getCampaignStageCompletedRounds(3)).toBe(1);
      state.currentProfileId = "member-b";
      expect(getCampaignStageCompletedRounds(3)).toBe(0);
    });

    it("大區梯次自成一組，不跟全教會混著湊", () => {
      const church = planGroups.DEFAULT_PLAN_GROUPS.find(group => group.key === "r2warmup_church");
      const taoyuan = { ...church, key: "r2warmup_church:桃園", members: church.members.map((member, i) => ({ planId: `t${i}`, slot: member.slot })) };
      state.planGroups = [church, taoyuan];
      const cohort = i => month(`t${i}`, `cohort_${i}`, 1, 100, "church_campaign_stage_cohort");
      state.activePlans = [jan(), feb(), cohort(2)];
      expect(getCampaignStageCompletedRounds(3)).toBe(0);
      expect(getPlanAutoAwardStatus(cohort(2))).toMatchObject({ groupKey: "r2warmup_church:桃園", collected: 1 });
      state.activePlans = [cohort(0), cohort(1), cohort(2)];
      expect(getCampaignStageCompletedRounds(3)).toBe(1);
    });

    it("拆之前就讀完撒母耳記的人：打卡還在 1 月的報名上，2、3 月照樣算完成", () => {
      const logs = ["撒母耳記上", "撒母耳記下"].flatMap(book => expandPlanBooksToChapters([book], BIBLE_BOOK_CHAPTERS)
        .flatMap(ch => [1, 2].map(round => ({ ...ch, round, plan_id: `row-${JAN}` }))));
      state.activePlans = [jan(3, 10)];
      state.readingLogs = logs;
      expect(getCampaignStageCompletedRounds(3)).toBe(2);
      state.readingLogs = logs.slice(1); // 少一章第一遍 → 撒上不算完成
      expect(getCampaignStageCompletedRounds(3)).toBe(0);
    });
  });
});
