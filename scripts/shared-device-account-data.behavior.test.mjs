// 同一台裝置換人用（#826）：登出／換人後不留上一個人的姓名、牧區、小組與獎章，裝置偏好保留。
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const A = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "甲會友", great_region: "甲大區", pastoral_zone: "甲牧區", small_group: "甲小組" };
const B = { id: "bbbbbbbb-0000-4000-8000-000000000002", name: "乙會友" };
const AWARD_DATE = "date_unlocked_church_stage_award_1_lvl_1";
const PREFERENCES = { reader_font_size: "24", reader_bible_version: "CUNP", nlc_speech_settings: '{"rate":1}', app_theme: "dark", verse_notes: "[]" };

let db, auth;

beforeEach(async () => {
  vi.resetModules();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://example.test/" });
  for (const name of ["document", "localStorage", "sessionStorage", "navigator", "location", "CustomEvent"]) {
    vi.stubGlobal(name, dom.window[name]);
  }
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("CHURCH_PLAN_PRESETS", {});
  vi.stubGlobal("getPresetKeyByName", () => null);
  vi.stubGlobal("getRoleDefinition", () => null);
  vi.stubGlobal("state", { isSupabaseMode: true, currentUser: {}, currentProfileId: null, activePlans: [], readingLogs: [], roleDefinitions: [], highlights: {} });
  await import("../js/auth.js");
  auth = dom.window.auth;
  vi.stubGlobal("auth", auth);
  await import("../js/db.js");
  db = dom.window.db || globalThis.db;
  db.refreshRoleDependentUI = vi.fn();
  Object.entries(PREFERENCES).forEach(([key, value]) => localStorage.setItem(key, value));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const everythingOnDevice = () => Object.keys(localStorage).map(key => `${key}=${localStorage.getItem(key)}`).join("\n");

function aUsedThisDevice() {
  db.applyNlcProfile(A);
  localStorage.setItem("cached_user_profile", JSON.stringify({ profile_id: A.id, ...A }));
  localStorage.setItem("user_profile", JSON.stringify(A));
  localStorage.setItem("unlocked_badges", '["church_stage_award_1"]');
  localStorage.setItem(AWARD_DATE, "2026年8月31日");
}

it("登出後沒有姓名、牧區、小組與獎章；偏好還在；本人再登入，獎章日期不變", async () => {
  aUsedThisDevice();
  auth._resetAppAuthState();
  await auth.clearAccountLocalData();

  for (const text of [A.name, A.great_region, A.pastoral_zone, A.small_group]) expect(everythingOnDevice()).not.toContain(text);
  expect(localStorage.getItem("unlocked_badges")).toBeNull();
  expect(localStorage.getItem(AWARD_DATE)).toBeNull();
  Object.entries(PREFERENCES).forEach(([key, value]) => expect(localStorage.getItem(key)).toBe(value));

  db.applyNlcProfile(B);
  expect(localStorage.getItem(AWARD_DATE)).toBeNull();
  auth._resetAppAuthState();
  await auth.clearAccountLocalData();
  db.applyNlcProfile(A);
  expect(localStorage.getItem(AWARD_DATE)).toBe("2026年8月31日");
});

it("沒按登出就換人登入：上一個人的牧區、小組不會留給沒填的人", () => {
  aUsedThisDevice();
  // 重新整理後 state.js 先拿快照開畫面
  state.currentUser = { ...JSON.parse(localStorage.getItem("cached_user_profile")), id: undefined };
  state.currentProfileId = null;
  state.activePlans = [{ id: "plan-of-a", currentRound: 3 }];
  localStorage.setItem("active_reading_plans", JSON.stringify(state.activePlans));
  localStorage.setItem("reading_logs", '[{"book":"創世記","chapter":1}]');
  db.applyNlcProfile(B);
  expect(state.activePlans).toEqual([]);
  expect(localStorage.getItem("active_reading_plans")).toBeNull();
  expect(localStorage.getItem("reading_logs")).toBeNull();
  expect(state.currentUser).toMatchObject({ id: B.id, name: B.name, great_region: "", pastoral_zone: "", small_group: "" });
  expect(localStorage.getItem("cached_user_profile")).toBeNull();
  expect(localStorage.getItem("unlocked_badges")).toBeNull();
});

it("舊版登出後留下的獎章：姓名不同就不收下", () => {
  localStorage.setItem("cached_user_profile", JSON.stringify({ name: A.name, pastoral_zone: A.pastoral_zone }));
  localStorage.setItem(AWARD_DATE, "2026年8月31日");
  db.applyNlcProfile(B);
  expect(localStorage.getItem(AWARD_DATE)).toBeNull();
});

it("更新前的開機快照沒記是誰的就不用；新版的照用", async () => {
  const legacy = JSON.stringify({ name: A.name, pastoral_zone: A.pastoral_zone });
  window.cloneChurchCampaign = () => ({});
  window.createChurchCampaignStageDefinitions = () => [];
  const bootState = async () => { vi.resetModules(); await import("../js/state.js"); return window.state.currentUser; };
  localStorage.setItem("cached_user_profile", legacy);
  expect(await bootState()).toMatchObject({ name: "", pastoral_zone: "" });
  localStorage.setItem("cached_user_profile", JSON.stringify({ ...JSON.parse(legacy), profile_id: A.id }));
  expect(await bootState()).toMatchObject({ name: A.name, pastoral_zone: A.pastoral_zone, profile_id: A.id });
});

it("別的分頁已換人登入：這一頁晚到的資料與舊票的回應都不寫回裝置", async () => {
  state.supabaseConfig = { url: "https://supabase.example.test", anonKey: "anon" };
  state.currentProfileId = A.id;
  auth.activateAppSession({ profileId: B.id });
  auth.getValidAccessToken = async () => "ticket-a";
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ edge_session: true, profile: A }), { status: 200 })));
  expect(await db.syncNlcSessionWithSupabase(true)).toBeNull();
  const ok = { data: [], error: null };
  expect(await db._applyLoadedUserData({ id: A.id, oidc: true }, {
    globalPlansResult: ok, profileResult: { data: A, error: null }, plansResult: ok, bootLogs: null
  })).toBe(false);
  expect(everythingOnDevice()).not.toContain(A.name);
});

it("登出後才回來的登入同步，不把上一個人寫回裝置", async () => {
  state.supabaseConfig = { url: "https://supabase.example.test", anonKey: "anon" };
  let signedIn = true;
  auth.isLoggedIn = () => signedIn;
  auth.getValidAccessToken = async () => "token";
  vi.stubGlobal("fetch", vi.fn(async () => {
    signedIn = false;
    return new Response(JSON.stringify({ edge_session: true, profile: A }), { status: 200 });
  }));
  expect(await db.syncNlcSessionWithSupabase(true)).toBeNull();
  expect(everythingOnDevice()).not.toContain(A.name);
  expect(state.currentProfileId).toBeNull();
});

it("補送途中票換成別人的（401 後重新取票）：不用那張票重送；同時進行的一般寫入不受影響", async () => {
  state.supabaseConfig = { url: "https://supabase.example.test", anonKey: "anon" };
  let bearer = A.id;
  auth.isAppSessionActive = () => true;
  auth._parseJwt = token => ({ sub: token });
  auth.getValidAccessToken = async force => { if (force) bearer = B.id; return bearer; };
  const bearers = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    bearers.push(init.headers.Authorization);
    return new Response(JSON.stringify({ error: "invalid_app_ticket" }), { status: 401 });
  }));
  db.useNlcDataClient(A.id);
  db._heldNlcClient = { owner: "test", client: state.supabase };
  const finalize = client => db.finalizeDailyQuizAttempt("pub-1", client);

  expect((await finalize(db.createReplayClient(A.id))).success).toBe(false);
  expect(bearers).toEqual([`Bearer ${A.id}`]);
  await finalize(); // 現在登入的是 B：自己的操作照常送
  expect(bearers.slice(1)).toEqual([`Bearer ${B.id}`, `Bearer ${B.id}`]);
});

it("舊的 Logto token：看得出是同一個會員才補送，看不出來就不送", async () => {
  const { bearerBelongsTo } = await import("../js/pwa/offline-replay-owner.mjs");
  const legacyAuth = { isAppSessionActive: () => false, _parseJwt: token => ({ sub: token }), getLogtoSubject: () => "sub-a" };
  expect(bearerBelongsTo(legacyAuth, "sub-a", A.id)).toBe(false);
  localStorage.setItem("offline_trusted_identity", JSON.stringify({ logtoSub: "sub-a", profile: A }));
  expect(bearerBelongsTo(legacyAuth, "sub-a", A.id)).toBe(true);
  expect(bearerBelongsTo(legacyAuth, "sub-b", A.id)).toBe(false);
  expect(bearerBelongsTo(legacyAuth, "sub-a", B.id)).toBe(false);
  // 讀不出身分的憑證：不能拿本機另一顆 token 代替判斷
  expect(bearerBelongsTo({ ...legacyAuth, _parseJwt: () => null }, "opaque", A.id)).toBe(false);
});

it("舊的 Logto 登入換了人：晚到的載入不套用", () => {
  state.currentProfileId = A.id;
  auth.isLoggedIn = () => true;
  let subject = "sub-a";
  auth.getIdentitySubject = () => subject;
  expect(db._isStillSignedInAs(A.id, "sub-a")).toBe(true);
  subject = "sub-b";
  expect(db._isStillSignedInAs(A.id, "sub-a")).toBe(false);
});

it("重設進度的回應晚到、裝置已換人：不刪到別人的獎章", async () => {
  const { cleanPlanAssociatedBadges } = await import("../js/modules/plan-progress-reset.mjs");
  db.applyNlcProfile(B);
  localStorage.setItem("unlocked_badges", '["church_stage_award_1"]');
  state.currentProfileId = A.id; // 還停在上一個人的分頁
  cleanPlanAssociatedBadges({ id: "p1", stageNo: 1 });
  expect(localStorage.getItem("unlocked_badges")).toBe('["church_stage_award_1"]');
  state.currentProfileId = B.id;
  cleanPlanAssociatedBadges({ id: "p1", stageNo: 1 });
  expect(localStorage.getItem("unlocked_badges")).toBe("[]");
});

it("剛更新、舊快照沒記 id 就換人登入：上一個人的離線計畫與打卡也清掉；同一個人則保留", () => {
  const seed = () => {
    localStorage.setItem("offline_trusted_identity", JSON.stringify({ profile: A }));
    localStorage.setItem("active_reading_plans", '[{"id":"plan-of-a"}]');
  };
  seed();
  db.applyNlcProfile(A);
  expect(localStorage.getItem("active_reading_plans")).not.toBeNull();
  state.currentUser = {};
  seed();
  db.applyNlcProfile(B);
  expect(localStorage.getItem("active_reading_plans")).toBeNull();
});

it("同一個人的更新沒帶牧區時，照舊保留原值", () => {
  db.applyNlcProfile(A);
  db.applyNlcProfile({ id: A.id, name: A.name });
  expect(state.currentUser.pastoral_zone).toBe(A.pastoral_zone);
});

it("登出途中才載入完的資料不寫回裝置", async () => {
  aUsedThisDevice();
  auth._resetAppAuthState();
  await auth.clearAccountLocalData();
  const ok = { data: [], error: null };
  const applied = await db._applyLoadedUserData({ id: A.id, oidc: true }, {
    globalPlansResult: ok, profileResult: { data: A, error: null }, plansResult: ok, bootLogs: null
  });
  expect(applied).toBe(false);
  expect(everythingOnDevice()).not.toContain(A.name);
  expect(state.currentProfileId).toBeNull();
});
