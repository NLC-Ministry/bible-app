// @vitest-environment jsdom
// #779：開機資料等待鏈。實際跑 db.js 的 loadUserData，假的是各個請求。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIGHLIGHTS_MERGED_EVENT, paintVerseHighlights } from "../js/data/highlight-merge.mjs";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ok = data => ({ data, error: null });
const row = (verse, color) => ({ book: "詩篇", chapter: 1, verse, color, updated_at: "server" });
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let db;
let plans;
let highlights;
let groups;
let achievements;

beforeEach(async () => {
  vi.resetModules();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  localStorage.clear();
  localStorage.setItem("bible_highlights_owner", ME);
  achievements = vi.fn(async () => {});
  vi.stubGlobal("auth", { isLoggedIn: () => true });
  vi.stubGlobal("CHURCH_PLAN_PRESETS", {});
  vi.stubGlobal("getPresetKeyByName", () => null);
  vi.stubGlobal("getRoleDefinition", () => null);
  vi.stubGlobal("safeStorageSet", vi.fn());
  vi.stubGlobal("checkAchievements", achievements);
  const query = { select: () => query, eq: () => query, order: () => query, maybeSingle: () => query };
  vi.stubGlobal("state", {
    isSupabaseMode: true,
    supabase: { from: () => query },
    currentUser: {},
    currentProfileId: ME,
    readingLogs: [],
    activePlans: [],
    globalPlans: [],
    highlights: {},
    highlightTimestamps: {}
  });
  await import("../js/db.js?boot-data-chain");
  db = window.db;
  plans = deferred();
  highlights = deferred();
  groups = deferred();
  vi.spyOn(db, "getCurrentDbUser").mockResolvedValue({ id: ME, oidc: true });
  vi.spyOn(db, "batchSelect").mockReturnValue(plans.promise);
  vi.spyOn(db, "fetchAllHighlights").mockReturnValue(highlights.promise);
  vi.spyOn(db, "loadPlanGroups").mockReturnValue(groups.promise);
  vi.spyOn(db, "loadBootReadingLogs").mockResolvedValue({
    logsResult: ok([]), scope: { mode: "all" }, digest: null, openPlanIds: [], closedPlanIds: []
  });
  vi.spyOn(db, "calculateStreak").mockImplementation(() => {});
  vi.spyOn(db, "saveReadingLogOfflineSnapshot").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const plansArrive = () => plans.resolve([ok([]), ok(null), ok([])]);

describe("loadUserData 的等待鏈", () => {
  it("三個第一波請求同時發出；計畫一回來就讀打卡，不等螢光筆和獎項分組", async () => {
    void db.loadUserData(true);
    await flush();
    expect(db.batchSelect).toHaveBeenCalledTimes(1);
    expect(db.fetchAllHighlights).toHaveBeenCalledTimes(1);
    expect(db.loadPlanGroups).toHaveBeenCalledTimes(1);
    expect(db.loadBootReadingLogs).not.toHaveBeenCalled();
    plansArrive();
    await flush();
    expect(db.loadBootReadingLogs).toHaveBeenCalledTimes(1);
  });

  it("獎項分組到了才結算獎章；螢光筆一直沒回來也載得完", async () => {
    const load = db.loadUserData(true);
    plansArrive();
    await flush();
    expect(achievements).not.toHaveBeenCalled();
    groups.resolve([]);
    expect(await load).toBe(true);
    expect(achievements).toHaveBeenCalledTimes(1);
  });

  it("skipReadingLogs（測驗／批改頁）不抓螢光筆", async () => {
    const load = db.loadUserData(true, { skipReadingLogs: true });
    plansArrive();
    groups.resolve([]);
    await load;
    expect(db.fetchAllHighlights).not.toHaveBeenCalled();
    expect(db.loadBootReadingLogs).not.toHaveBeenCalled();
  });
});

describe("晚到的螢光筆", () => {
  async function loaded() {
    const load = db.loadUserData(true);
    plansArrive();
    groups.resolve([]);
    await load;
  }

  it("補進 state、寫回本機並發出通知；本機既有的顏色優先", async () => {
    state.highlights = { "詩篇_1_1": "#aaaaaa" };
    const merged = vi.fn();
    window.addEventListener(HIGHLIGHTS_MERGED_EVENT, merged, { once: true });
    await loaded();
    expect(merged).not.toHaveBeenCalled();
    highlights.resolve(ok([row(1, "#111111"), row(2, "#222222")]));
    await flush();
    expect(state.highlights).toEqual({ "詩篇_1_1": "#aaaaaa", "詩篇_1_2": "#222222" });
    expect(JSON.parse(localStorage.getItem("bible_highlights"))).toEqual(state.highlights);
    expect(merged).toHaveBeenCalledTimes(1);
  });

  it("等待期間剛清除的標註不會被舊回應加回來", async () => {
    state.highlights = { "詩篇_1_1": "#111111" };
    await loaded();
    delete state.highlights["詩篇_1_1"];
    state.isSupabaseMode = false; // 只要記錄這次清除，不真的送出
    await db.deleteHighlight("詩篇", 1, 1);
    highlights.resolve(ok([row(1, "#111111"), row(2, "#222222")]));
    await flush();
    expect(state.highlights).toEqual({ "詩篇_1_2": "#222222" });
  });

  it("這次讀取之前的清除不影響合併（伺服器仍有就補回）", async () => {
    state.isSupabaseMode = false;
    await db.deleteHighlight("詩篇", 1, 1);
    state.isSupabaseMode = true;
    await loaded();
    highlights.resolve(ok([row(1, "#111111")]));
    await flush();
    expect(state.highlights).toEqual({ "詩篇_1_1": "#111111" });
  });

  it("換人：先清掉上一位的本機標註；回應到達時已經又換人就不併", async () => {
    localStorage.setItem("bible_highlights_owner", OTHER);
    state.highlights = { "詩篇_1_9": "#999999" };
    localStorage.setItem("bible_highlights", JSON.stringify(state.highlights));
    localStorage.setItem("bible_highlight_timestamps", JSON.stringify({ "詩篇_1_9": "t" }));
    await loaded();
    expect(state.highlights).toEqual({});
    // 回應還沒到就重新整理，也不能把上一位的標註讀回來
    expect(localStorage.getItem("bible_highlights")).toBeNull();
    expect(localStorage.getItem("bible_highlight_timestamps")).toBeNull();
    state.currentProfileId = OTHER;
    highlights.resolve(ok([row(1, "#111111")]));
    await flush();
    expect(state.highlights).toEqual({});
  });

  it("另一個分頁換了帳號、或帳號資料已被清掉：不併也不寫回", async () => {
    for (const owner of [OTHER, null]) {
      highlights = deferred();
      db.fetchAllHighlights.mockReturnValue(highlights.promise);
      await loaded();
      localStorage.removeItem("bible_highlights");
      if (owner) localStorage.setItem("bible_highlights_owner", owner);
      else localStorage.removeItem("bible_highlights_owner");
      highlights.resolve(ok([row(1, "#111111")]));
      await flush();
      expect(state.highlights).toEqual({});
      expect(localStorage.getItem("bible_highlights")).toBeNull();
      localStorage.setItem("bible_highlights_owner", ME);
    }
  });

  it.each([["舊的先到", true], ["新的先到", false]])("同帳號重疊讀取只用最新那輪（%s）", async (_name, oldFirst) => {
    const older = highlights;
    await loaded();
    const newer = deferred();
    db.fetchAllHighlights.mockReturnValue(newer.promise);
    await loaded();
    const arrivals = [() => older.resolve(ok([row(1, "#000001")])), () => newer.resolve(ok([row(1, "#000002")]))];
    for (const arrive of oldFirst ? arrivals : arrivals.reverse()) {
      arrive();
      await flush();
    }
    expect(state.highlights).toEqual({ "詩篇_1_1": "#000002" });
  });

  it.each([["合併時刪除還沒完成", false], ["刪除在讀取之後才完成", true]])("先清除、再讀取，不會復活標註（%s）", async (_name, finishFirst) => {
    const removal = deferred();
    const chain = { delete: () => chain, eq: () => chain, then: (res, rej) => removal.promise.then(res, rej) };
    const original = state.supabase;
    state.supabase = { from: () => chain };
    const deleting = db.deleteHighlight("詩篇", 1, 1);
    await flush();
    state.supabase = original;
    await loaded();
    if (finishFirst) {
      removal.resolve({ error: null });
      await deleting;
    }
    highlights.resolve(ok([row(1, "#111111")]));
    await flush();
    expect(state.highlights).toEqual({});
    removal.resolve({ error: null });
    await deleting;
  });

  it("讀取失敗維持本機既有的標註", async () => {
    state.highlights = { "詩篇_1_1": "#aaaaaa" };
    await loaded();
    highlights.reject(new Error("offline"));
    await flush();
    expect(state.highlights).toEqual({ "詩篇_1_1": "#aaaaaa" });
  });
});

it("paintVerseHighlights 就地補上、換掉、拿掉標註，不換 DOM", () => {
  document.body.innerHTML = '<div id="c"><p class="bible-verse" data-verse="1"></p><p class="bible-verse" data-verse="2" data-highlight="#222222"></p></div>';
  const container = document.getElementById("c");
  const [first, second] = container.children;
  paintVerseHighlights(container, { bookName: "詩篇", chapter: 1, highlights: { "詩篇_1_1": "#111111" } });
  expect(container.children[0]).toBe(first);
  expect(first.getAttribute("data-highlight")).toBe("#111111");
  expect(first.style.getPropertyValue("--verse-highlight-color")).toBe("#111111");
  expect(second.hasAttribute("data-highlight")).toBe(false);
});
