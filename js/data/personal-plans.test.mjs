import { describe, expect, it } from "vitest";
import {
  PERSONAL_PLAN_LIMIT,
  PERSONAL_PLAN_NAME_MAX,
  buildPersonalPlanFields,
  buildPersonalPlanInsert,
  canCreatePersonalPlan,
  collectTakenPlanNames,
  countActivePersonalPlans,
  hasReadingDay,
  isPersonalPlan,
  personalPlanErrorMessage,
  taipeiTodayISO,
  uniquePersonalPlanName,
  validatePersonalPlanName
} from "./personal-plans.mjs";

const TODAY = "2026-10-10";
const personal = (id, endDate) => ({ id, isPersonal: true, endDate });

describe("#473 個人計畫上限（每人 5 個進行中）", () => {
  it("第 6 個進行中的個人計畫被擋；已結束的不算", () => {
    const five = [1, 2, 3, 4, 5].map(n => personal(`p${n}`, "2026-12-31"));
    expect(countActivePersonalPlans(five, TODAY)).toBe(5);
    expect(canCreatePersonalPlan(five, TODAY)).toBe(false);

    const fourAndEnded = [...five.slice(0, 4), personal("old", "2026-10-09")];
    expect(countActivePersonalPlans(fourAndEnded, TODAY)).toBe(4);
    expect(canCreatePersonalPlan(fourAndEnded, TODAY)).toBe(true);
  });

  it("今天結束的仍算進行中（end_date ≥ 今天，跟觸發器同一條規則）", () => {
    expect(countActivePersonalPlans([personal("p", TODAY)], TODAY)).toBe(1);
  });

  it("教會計畫、舊版沒有 global_plan_id 的列都不算個人計畫", () => {
    const plans = [
      { id: "church", globalPlanId: "g", endDate: "2026-12-31" },
      { id: "legacy", globalPlanId: null, presetKey: null, endDate: "2026-12-31" },
      ...[1, 2, 3, 4].map(n => personal(`p${n}`, "2026-12-31"))
    ];
    expect(isPersonalPlan(plans[1])).toBe(false);
    expect(countActivePersonalPlans(plans, TODAY)).toBe(4);
    expect(canCreatePersonalPlan(plans, TODAY)).toBe(true);
    expect(PERSONAL_PLAN_LIMIT).toBe(5);
  });

  it("台北日期：UTC 16:30 已經是台北隔天", () => {
    expect(taipeiTodayISO(new Date("2026-10-09T16:30:00Z"))).toBe("2026-10-10");
  });
});

describe("#473 表單欄位", () => {
  const base = { name: "  暑假   讀完新約 ", books: ["馬太福音", "馬可福音", "馬太福音"] };

  it("固定日期：起訖日照填，名稱整理空白、書卷去重", () => {
    const result = buildPersonalPlanFields({ ...base, isFixed: true, startDate: "2026-10-01", endDate: "2026-12-31" }, TODAY);
    expect(result).toEqual({
      ok: true,
      fields: {
        name: "暑假 讀完新約",
        start_date: "2026-10-01",
        end_date: "2026-12-31",
        target_books: ["馬太福音", "馬可福音"],
        is_fixed: true
      }
    });
  });

  it("指定天數：從今天起算，第 N 天結束", () => {
    const result = buildPersonalPlanFields({ ...base, isFixed: false, durationDays: "30" }, TODAY);
    expect(result.ok).toBe(true);
    expect(result.fields).toMatchObject({ start_date: TODAY, end_date: "2026-11-08", is_fixed: false });
  });

  it("編輯指定天數的計畫保留原本的開始日", () => {
    const result = buildPersonalPlanFields({ ...base, isFixed: false, startDate: "2026-10-01", durationDays: 10 }, TODAY);
    expect(result.fields).toMatchObject({ start_date: "2026-10-01", end_date: "2026-10-10" });
  });

  it.each([
    [{ ...base, name: "   " }, "請輸入計畫名稱。"],
    [{ ...base, name: "長".repeat(41) }, "計畫名稱最多 40 個字。"],
    [{ ...base, books: [] }, "請至少選一卷書。"],
    [{ ...base, isFixed: true, startDate: "", endDate: "2026-12-31" }, "請選擇開始與結束日期。"],
    [{ ...base, isFixed: true, startDate: "2026-12-31", endDate: "2026-12-01" }, "開始日期不能晚於結束日期。"],
    [{ ...base, isFixed: true, startDate: "2026-09-01", endDate: "2026-10-09" }, "結束日期不能早於今天。"],
    [{ ...base, isFixed: false, durationDays: "0" }, "請輸入有效的計畫天數。"]
  ])("擋下不合法的輸入 %#", (input, message) => {
    expect(buildPersonalPlanFields(input, TODAY)).toEqual({ ok: false, message });
  });

  it("名稱驗證單獨可用（已開始打卡只能改名）", () => {
    expect(validatePersonalPlanName("新名字")).toBe("");
    expect(validatePersonalPlanName("")).toBe("請輸入計畫名稱。");
  });

  it("寫入列：is_personal、不掛教會計畫、從第一遍開始", () => {
    const { fields } = buildPersonalPlanFields({ ...base, isFixed: false, durationDays: 7 }, TODAY);
    expect(buildPersonalPlanInsert("user-1", fields)).toEqual({
      user_id: "user-1",
      ...fields,
      is_personal: true,
      global_plan_id: null,
      preset_key: null,
      current_round: 1,
      upgrade_prompt_handled: false,
      reading_days_per_week: 7,
      rest_weekdays: []
    });
  });
});

describe("#802 個人計畫不能同名", () => {
  const church = [{ id: "g1", name: "第3階段｜第二輪熱身賽" }];
  const own = [
    { id: "a", name: "約翰福音 21 天", isPersonal: true, endDate: "2026-01-01" },
    { id: "b", name: "晚上讀", isPersonal: true }
  ];

  it("教會計畫、內建階段、自己其他的個人計畫（含已結束）都算；多餘空白不影響", () => {
    const taken = collectTakenPlanNames({ activePlans: own, globalPlans: church, presets: [{ name: "第1階段｜第一輪熱身賽" }] });
    for (const name of ["約翰福音  21 天 ", "晚上讀", "第3階段｜第二輪熱身賽", "第1階段｜第一輪熱身賽"]) {
      expect(validatePersonalPlanName(name, taken)).toContain("同名");
      expect(buildPersonalPlanFields({ name, books: ["約翰福音"], startDate: TODAY, endDate: TODAY }, TODAY, taken).message).toContain("同名");
    }
    expect(validatePersonalPlanName("早上讀", taken)).toBe("");
  });

  it("編輯：名稱沒改不擋（即使教會後來開了同名計畫），改成別份的名稱才擋", () => {
    const editingPlan = { id: "b", name: church[0].name, isPersonal: true };
    const taken = collectTakenPlanNames({ activePlans: [own[0], editingPlan], globalPlans: church, editingPlan });
    expect(validatePersonalPlanName(editingPlan.name, taken)).toBe("");
    expect(validatePersonalPlanName(own[0].name, taken)).toContain("同名");
  });

  it("自動編號：依序找沒用過的號碼，總長不超過上限", () => {
    expect(uniquePersonalPlanName("新約 52 週", [])).toBe("新約 52 週");
    expect(uniquePersonalPlanName("新約 52 週", ["新約 52 週", "新約 52 週（2）"])).toBe("新約 52 週（3）");
    const long = "長".repeat(PERSONAL_PLAN_NAME_MAX);
    const next = uniquePersonalPlanName(long, [long]);
    expect(next).toHaveLength(PERSONAL_PLAN_NAME_MAX);
    expect(next.endsWith("（2）")).toBe(true);
  });
});

describe("#802 hasReadingDay", () => {
  it("頭尾都算、滿七天一定有；日期缺漏或顛倒當成沒有", () => {
    // 2027-01-02 是週六
    expect(hasReadingDay("2027-01-02", "2027-01-02", [0, 1, 2, 3, 4, 5])).toBe(true);
    expect(hasReadingDay("2027-01-02", "2027-01-02", [6])).toBe(false);
    expect(hasReadingDay("2027-01-02", "2027-01-07", [0, 1, 2, 3, 4, 6])).toBe(false);
    expect(hasReadingDay("2027-01-02", "2027-01-08", [0, 1, 2, 3, 4, 6])).toBe(true);
    expect(hasReadingDay("2027-01-02", "2027-12-31", [0, 1, 2, 3, 4, 5, 6])).toBe(false);
    expect(hasReadingDay(undefined, "2027-01-08", [])).toBe(false);
    expect(hasReadingDay("2027-01-08", "2027-01-02", [])).toBe(false);
  });
});

describe("#473 伺服器錯誤轉成提示", () => {
  it("上限與鎖定各有說明，其他錯誤用預設文字", () => {
    expect(personalPlanErrorMessage({ message: "personal_plan_limit_reached" })).toContain("最多 5 個進行中");
    expect(personalPlanErrorMessage({ message: "personal_plan_locked_after_first_log" })).toContain("名稱仍可修改");
    expect(personalPlanErrorMessage({ message: "boom" }, "失敗")).toBe("失敗");
  });
});
