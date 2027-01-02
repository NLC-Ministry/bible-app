// 同一台裝置換人用：獎章紀錄跟著帳號走（#826）
import { beforeEach, describe, expect, it, vi } from "vitest";
import { claimBadgeRecords, isBadgeRecordKey, ownBadgeStorage, stashBadgeRecords } from "./badge-records.mjs";

const A = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "甲會友" };
const B = { id: "bbbbbbbb-0000-4000-8000-000000000002", name: "乙會友" };

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); }
  };
}

const AWARDS_OF_A = {
  unlocked_badges: '["church_stage_award_1"]',
  notified_church_stage_award_1: "true",
  church_stage_award_1_unlocked: "true",
  date_unlocked_church_stage_award_1_lvl_1: "2026年8月31日",
  church_stage_completed_rounds_1: "2",
  church_r1final_synthesized: "1",
  church_r1final_iron_tier: "3",
  church_r1final_rounds_church_r1final_2026_09: "1"
};
const PREFERENCES = { reader_font_size: "24", reader_bible_version: "CUNP", nlc_speech_settings: "{}", app_theme: "dark" };

let storage;
const activeBadgeRecords = () => {
  const records = {};
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (isBadgeRecordKey(key)) records[key] = storage.getItem(key);
  }
  return records;
};

beforeEach(() => { storage = memoryStorage({ ...PREFERENCES }); });

describe("獎章紀錄跟著帳號", () => {
  it("登出後清掉、下一個人看不到；本人再登入，日期和鐵獎都不變", () => {
    claimBadgeRecords(storage, A);
    Object.entries(AWARDS_OF_A).forEach(([key, value]) => storage.setItem(key, value));
    stashBadgeRecords(storage);
    expect(activeBadgeRecords()).toEqual({});

    claimBadgeRecords(storage, B);
    expect(activeBadgeRecords()).toEqual({});
    storage.setItem("date_unlocked_church_stage_award_1_lvl_1", "2027年1月2日");
    stashBadgeRecords(storage);

    claimBadgeRecords(storage, A);
    expect(activeBadgeRecords()).toEqual(AWARDS_OF_A);
    stashBadgeRecords(storage);
    claimBadgeRecords(storage, B);
    expect(activeBadgeRecords()).toEqual({ date_unlocked_church_stage_award_1_lvl_1: "2027年1月2日" });
    Object.entries(PREFERENCES).forEach(([key, value]) => expect(storage.getItem(key)).toBe(value));
  });

  it("沒按登出就換人登入，也不會混在一起", () => {
    claimBadgeRecords(storage, A);
    Object.entries(AWARDS_OF_A).forEach(([key, value]) => storage.setItem(key, value));
    claimBadgeRecords(storage, B);
    expect(activeBadgeRecords()).toEqual({});
    claimBadgeRecords(storage, A);
    expect(activeBadgeRecords()).toEqual(AWARDS_OF_A);
  });

  it("登出後、重新載入前才寫進來的，仍算上一個人的，且不蓋掉原本的日期", () => {
    claimBadgeRecords(storage, A);
    Object.entries(AWARDS_OF_A).forEach(([key, value]) => storage.setItem(key, value));
    stashBadgeRecords(storage);
    storage.setItem("date_unlocked_church_stage_award_1_lvl_1", "2027年1月2日");
    storage.setItem("unlocked_badges", '["church_stage_award_2"]');
    claimBadgeRecords(storage, B);
    expect(activeBadgeRecords()).toEqual({});
    claimBadgeRecords(storage, A);
    expect(activeBadgeRecords()).toEqual({
      ...AWARDS_OF_A, unlocked_badges: '["church_stage_award_1","church_stage_award_2"]'
    });
  });

  it("同一個人重複確認身分不動到紀錄", () => {
    claimBadgeRecords(storage, A);
    Object.entries(AWARDS_OF_A).forEach(([key, value]) => storage.setItem(key, value));
    claimBadgeRecords(storage, A);
    expect(activeBadgeRecords()).toEqual(AWARDS_OF_A);
  });

  it("空間不夠封存時還是要清掉", () => {
    claimBadgeRecords(storage, A);
    Object.entries(AWARDS_OF_A).forEach(([key, value]) => storage.setItem(key, value));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    storage.setItem = () => { throw new Error("QuotaExceededError"); };
    stashBadgeRecords(storage);
    expect(activeBadgeRecords()).toEqual({});
  });
});

describe("更新前沒記主人的紀錄", () => {
  const withLegacy = extra => { storage = memoryStorage({ ...AWARDS_OF_A, ...extra }); };

  it("身分快照是同一個人、或什麼線索都沒有：收下", () => {
    withLegacy({ offline_trusted_identity: JSON.stringify({ profile: A }) });
    claimBadgeRecords(storage, A);
    expect(activeBadgeRecords()).toEqual(AWARDS_OF_A);
    withLegacy({});
    claimBadgeRecords(storage, A);
    expect(activeBadgeRecords()).toEqual(AWARDS_OF_A);
  });

  it("舊版登出後：姓名快照是同一個人才收下，別人的丟掉", () => {
    const cached_user_profile = JSON.stringify({ name: A.name });
    withLegacy({ cached_user_profile });
    claimBadgeRecords(storage, A);
    expect(activeBadgeRecords()).toEqual(AWARDS_OF_A);
    withLegacy({ cached_user_profile });
    claimBadgeRecords(storage, B);
    expect(activeBadgeRecords()).toEqual({});
  });
});

it("別的分頁換人登入後，還停在上一個人的這一頁讀不到、也寫不進去", () => {
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("state", { currentProfileId: A.id });
  claimBadgeRecords(storage, A);
  ownBadgeStorage().setItem("church_r1final_iron_tier", "3");
  claimBadgeRecords(storage, B);
  ownBadgeStorage().setItem("church_r1final_iron_tier", "9");
  expect(ownBadgeStorage().getItem("church_r1final_iron_tier")).toBeNull();
  expect(activeBadgeRecords()).toEqual({});
  vi.unstubAllGlobals();
});
