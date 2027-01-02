// 同一台裝置換人用（#826）：離線紀錄只能由本人送出。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PwaCoordinator } from "./PwaCoordinator.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const DAY = 24 * 60 * 60 * 1000;

class MemoryDb {
  constructor() { this.records = new Map(); }
  async getAll() { return [...this.records.values()].map(value => structuredClone(value)); }
  async put(_store, value) { this.records.set(value.id, structuredClone(value)); return value.id; }
  async delete(_store, id) { this.records.delete(id); }
}

let store, online, sent, submitAnswer, finalize, coordinator, statuses;

// 換人＝登出後整頁重新載入：裝置上的佇列（store）留著，其他都是新的。
function signIn(profileId) {
  vi.stubGlobal("window", new EventTarget());
  window.pwaDataStore = store;
  window.state = { isSupabaseMode: true, currentProfileId: profileId, currentUser: { id: profileId }, activePlan: { id: `plan-of-${profileId}`, currentRound: 1 } };
  window.state.supabase = {
    from: () => ({ upsert: async row => { sent.push(row); return { error: null }; } })
  };
  submitAnswer = vi.fn(async () => ({ success: true }));
  finalize = vi.fn(async () => ({ success: true }));
  window.auth = {
    isLoggedIn: () => Boolean(window.state.currentProfileId), isAppSessionActive: () => true,
    getValidAccessToken: async () => window.state.currentProfileId, _parseJwt: token => ({ sub: token })
  };
  window.db = {
    getCurrentDbUser: async () => (window.state.currentProfileId ? { id: window.state.currentProfileId, oidc: true } : null),
    logChapterRead: vi.fn(async () => {}),
    submitDailyQuizAnswer: submitAnswer,
    finalizeDailyQuizAttempt: finalize
  };
}

// initialize() 的其餘部分（Service Worker 註冊）在 jsdom 沒有作用，直接跑真的接線。
async function boot(profileId) {
  signIn(profileId);
  coordinator = new PwaCoordinator();
  statuses = [];
  await coordinator.initialize();
  coordinator.syncManager.addEventListener("status", event => statuses.push(event.detail));
  await coordinator.syncManager.syncPending();
}

const records = () => [...store.records.values()];

beforeEach(() => {
  // 只用到這幾樣瀏覽器功能，不必為了它們開整個 jsdom
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  vi.stubGlobal("navigator", { get onLine() { return online; } });
  store = new MemoryDb();
  sent = [];
  online = true;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function offlineWorkByA() {
  await boot(A);
  online = false;
  await window.db.logChapterRead("創世記", 1, true);
  await window.db.submitDailyQuizAnswer("pub-1", "q1", 2, 5);
  await window.db.finalizeDailyQuizAttempt("pub-1");
  online = true;
}

describe("離線紀錄只由本人送出", () => {
  it("A 離線打卡 → 登出 → B 登入：B 沒有多出紀錄；A 再登入後補上", async () => {
    await offlineWorkByA();
    await boot(B);
    expect(sent).toEqual([]);
    expect(records().every(record => record.status === "pending" && record.attempts === 0)).toBe(true);

    await boot(A);
    expect(sent).toMatchObject([{ user_id: A, plan_id: `plan-of-${A}`, book: "創世記", chapter: 1 }]);
    expect(records()).toEqual([]);
  });

  it("小測驗的逐題作答與結算不會換人", async () => {
    await offlineWorkByA();
    await boot(B);
    expect(submitAnswer).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();

    await boot(A);
    expect(submitAnswer).toHaveBeenCalledWith("pub-1", "q1", 2, 5, window.state.supabase);
    expect(finalize).toHaveBeenCalledWith("pub-1", window.state.supabase);
  });

  it("同一個人離線打卡後恢復連線，照舊自動補上", async () => {
    await offlineWorkByA();
    window.dispatchEvent(new Event("online"));
    await coordinator.syncManager.syncPending();
    expect(sent).toMatchObject([{ user_id: A }]);
    expect(records()).toEqual([]);
    expect(statuses.at(-1)).toMatchObject({ status: "complete", pending: 0 });
  });

  it("別人的紀錄再多，也不擋自己的補送、不算進待送數字", async () => {
    await boot(A);
    online = false;
    for (let chapter = 1; chapter <= 30; chapter++) await window.db.logChapterRead("創世記", chapter, true);
    signIn(B);
    coordinator = new PwaCoordinator();
    await coordinator.initialize();
    statuses = [];
    coordinator.syncManager.addEventListener("status", event => statuses.push(event.detail));
    await window.db.logChapterRead("出埃及記", 1, true);
    expect(statuses.at(-1)).toMatchObject({ status: "queued", pending: 1 });

    online = true;
    await coordinator.syncManager.syncPending();
    expect(sent).toMatchObject([{ user_id: B, book: "出埃及記" }]);
    expect(statuses.at(-1)).toMatchObject({ status: "complete", pending: 0 });
    expect(records()).toHaveLength(30);
    expect(records().every(record => record.status === "pending" && record.attempts === 0)).toBe(true);
  });

  const legacy = (identity, overrides = {}) => ({
    id: `legacy-${identity}`, type: "SET_CHAPTER_READ_STATE", status: "pending", attempts: 0, nextAttemptAt: 0,
    createdAt: new Date().toISOString(), idempotencyKey: `reading:${identity}:p1:創世記:1:1`,
    payload: { planId: "p1", book: "創世記", chapter: 1, round: 1, isChecked: true, readAt: "2027-01-01T00:00:00Z" },
    ...overrides
  });

  it("更新前的舊紀錄：認得出的由本人送，認不出的（姓名、current）誰都不送", async () => {
    for (const identity of [A, "王小明", "current"]) await store.put("", legacy(identity));
    await boot(B);
    expect(sent).toEqual([]);
    await boot(A);
    expect(sent).toMatchObject([{ user_id: A }]);
    expect(records().map(record => record.id).sort()).toEqual(["legacy-current", "legacy-王小明"].sort());
  });

  it("別人的（含認不出的、已失敗的）放超過 30 天才刪；自己的不刪", async () => {
    const daysAgo = days => new Date(Date.now() - days * DAY).toISOString();
    await store.put("", legacy(A, { id: "a-29", createdAt: daysAgo(29) }));
    await store.put("", legacy(A, { id: "a-31", createdAt: daysAgo(31) }));
    await store.put("", legacy(A, { id: "a-failed", createdAt: daysAgo(31), status: "failed" }));
    await store.put("", legacy("current", { id: "unknown-31", createdAt: daysAgo(31) }));
    await store.put("", legacy(B, { id: "b-failed", createdAt: daysAgo(90), status: "failed" }));
    await boot(null);
    expect(records()).toHaveLength(5); // 還不知道是誰登入，什麼都不刪
    await boot(B);
    expect(records().map(record => record.id).sort()).toEqual(["a-29", "b-failed"]);
  });
});

describe("身分還不能確定時不送", () => {
  it("開機先用上次身分畫畫面的期間不送，背景確認後補送", async () => {
    await offlineWorkByA();
    signIn(A);
    window.state.optimisticBootPending = true;
    coordinator = new PwaCoordinator();
    await coordinator.initialize();
    await coordinator.syncManager.syncPending();
    expect(sent).toEqual([]);

    window.state.optimisticBootPending = false;
    window.dispatchEvent(new CustomEvent("auth:background-sync-settled"));
    await coordinator.syncManager.syncPending();
    expect(sent).toMatchObject([{ user_id: A }]);
  });

  it("手上的短效票是另一個人的（別的分頁換人登入）就不送", async () => {
    await offlineWorkByA();
    let ticketOwner = B;
    window.auth = {
      isLoggedIn: () => true, isAppSessionActive: () => true,
      getValidAccessToken: async () => ticketOwner, _parseJwt: token => ({ sub: token })
    };
    await coordinator.syncManager.syncPending();
    expect(sent).toEqual([]);
    ticketOwner = A;
    await coordinator.syncManager.syncPending();
    expect(sent).toMatchObject([{ user_id: A }]);
  });

  it("別的分頁登出後，這一頁不送也不清別人的過期紀錄", async () => {
    await offlineWorkByA();
    await store.put("", { id: "b-old", type: "X", status: "pending", owner: B, createdAt: "2020-01-01T00:00:00Z" });
    window.auth.isLoggedIn = () => false;
    await coordinator.syncManager.syncPending();
    expect(sent).toEqual([]);
    expect(records()).toHaveLength(4);
  });

  it("清理過期紀錄的讀取期間換了人：不刪新登入者自己的", async () => {
    await boot(A);
    await store.put("", { id: "b-old", type: "X", status: "pending", attempts: 0, nextAttemptAt: 0, owner: B, createdAt: "2020-01-01T00:00:00Z" });
    const getAll = store.getAll.bind(store);
    store.getAll = async () => { const all = await getAll(); window.state.currentProfileId = B; return all; };
    await coordinator.syncManager.syncPending();
    expect(records()).toHaveLength(1);
  });

  it("打卡送出途中換人：排進佇列的仍是原本那個人的", async () => {
    await boot(A);
    window.db.logChapterRead = window.db.submitDailyQuizAnswer = null;
    const switchThenFail = async () => { window.state.currentProfileId = B; throw new TypeError("Failed to fetch"); };
    coordinator.originalLogChapterRead = null;
    window.db.logChapterRead = switchThenFail;
    coordinator.installReadingLogQueue();
    await window.db.logChapterRead("創世記", 1, true);
    expect(records()).toMatchObject([{ owner: A }]);
  });

  it("送到一半登出：那筆不算失敗，剩下的也留著", async () => {
    await offlineWorkByA();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    window.state.supabase.from = () => ({
      upsert: async () => { window.state.currentProfileId = null; throw Object.assign(new Error("unauthorized"), { status: 401 }); },
      select() { throw Object.assign(new Error("unauthorized"), { status: 401 }); }
    });
    await coordinator.syncManager.syncPending();
    expect(records()).toHaveLength(3);
    expect(records().every(record => record.status === "pending" && record.attempts === 0)).toBe(true);
    expect(submitAnswer).not.toHaveBeenCalled();
  });
});
