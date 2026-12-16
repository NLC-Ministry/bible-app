/** @vitest-environment jsdom */
// #768：鈴鐺「全部已讀」要連大測驗一起標記，做完重新計算數字；回報的新回覆維持未讀。
// js/app.js 一載入就會開機，這裡只取出鈴鐺相關的函式，配假的 db 來跑。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { markAllNotificationsRead } from "../js/modules/notification-read-all.mjs";

const read = path => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const slice = (source, from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`找不到 ${from}`);
  return source.slice(start, end);
};
const app = read("js/app.js");
const badgeSource = slice(app, "let careReminderBadgeLastRefresh", "\n\n")
  + "\n" + slice(app, "function updateCareReminderBadge(", "window.updateCareReminderBadge");
const listSource = `${slice(app, "async function renderNotificationsList() {", "\n}\n")}\n}`;
const bellSource = `${slice(app, "function initNotificationSystem() {", "\n}\n")}\n}`;
// 用 js/db.js 真正的「進行中的讀取共用一次」，才測得到讀到舊資料的情況
const inflightReads = () => new Function(`return { ${slice(read("js/db.js"), "_inflightReads: {},", "  applyNlcProfile(")} };`)();

function setup(failing = {}) {
  document.body.innerHTML = `
    <button id="btn-notification-bell"></button><span id="notification-bell-badge" hidden></span>
    <div id="notification-popover" class="hidden"><button id="btn-notification-read-all">全部已讀</button>
      <div id="notification-list-container"></div></div>`;
  // 伺服器上的未讀：每種一則，回報兩則
  const unread = { care: true, quiz: true, exam: true, review: true };
  // 每次讀取都拍下送出當下的狀態；held 有值時結果晚一點才回來
  const net = { held: null };
  const list = kind => () => db._dedupRead(kind, async () => {
    const result = { data: [{ id: kind, type: kind, status: unread[kind] ? "unread" : "read", message: kind }], error: null };
    if (net.held) await net.held;
    return result;
  });
  const mark = kind => vi.fn(async () => {
    if (failing[kind]) return { error: failing[kind] };
    unread[kind] = false;
    return { error: null };
  });
  const db = {
    ...inflightReads(),
    fetchCareReminders: list("care"),
    fetchAllNotifications: list("care"),
    fetchQuizNotifications: list("quiz"),
    fetchExamNotifications: list("exam"),
    fetchCommentaryReviewNotifications: list("review"),
    fetchIssueThreadUnread: async () => ({ total: 2, error: null }),
    acknowledgeAllCareReminders: mark("care"),
    acknowledgeQuizNotification: mark("quiz"),
    acknowledgeExamNotification: mark("exam"),
    acknowledgeCommentaryReviewNotification: mark("review")
  };
  const alert = vi.fn();
  const { refreshCareReminderBadge } = new Function(
    "db", "state", "alert", "markAllNotificationsRead", "getUserRoleCode", "getRoleDefinition", "safeEscapeHTML",
    `${badgeSource}\n${listSource}\n${bellSource}\ninitNotificationSystem();\nreturn { refreshCareReminderBadge };`
  )(db, { currentUser: { id: "u1" } }, alert, markAllNotificationsRead, () => "member", () => null, String);
  const button = document.getElementById("btn-notification-read-all");
  const badge = document.getElementById("notification-bell-badge");
  return {
    db, alert, button, unread, net, refreshCareReminderBadge,
    openBell: () => document.getElementById("btn-notification-bell").onclick(new Event("click")),
    unreadRows: () => [...document.querySelectorAll(".notification-item--unread .notification-item__body")].map(el => el.textContent),
    count: () => (badge.hidden ? 0 : Number(badge.textContent)),
    readAll: () => button.onclick(new Event("click"))
  };
}

describe("鈴鐺「全部已讀」（#768）", () => {
  let warn;
  beforeEach(() => { warn?.mockRestore(); warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });

  it("大測驗也標成已讀，只剩回報新回覆的數字（剛更新過數字也照樣重算）", async () => {
    const t = setup();
    await t.refreshCareReminderBadge();
    expect(t.count()).toBe(6);
    await t.readAll();
    expect(t.unread).toEqual({ care: false, quiz: false, exam: false, review: false });
    expect(t.db.acknowledgeExamNotification).toHaveBeenCalledWith(null);
    expect(t.count()).toBe(2);
    expect(t.unreadRows()).toEqual(["你的回報有 2 則新回覆，點此查看。"]);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.button.disabled).toBe(false);
  });

  it.each([
    ["care", "關心提醒"],
    ["quiz", "小測驗"],
    ["exam", "大測驗"],
    ["review", "經文注釋審核"]
  ])("%s 標記失敗：說出是哪一種，其他照常，數字跟實際未讀一致", async (kind, label) => {
    const t = setup({ [kind]: new Error("伺服器錯誤") });
    await t.readAll();
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert.mock.calls[0][0]).toContain(label);
    expect(Object.keys(t.unread).filter(key => t.unread[key])).toEqual([kind]);
    expect(t.count()).toBe(3);
    expect(t.unreadRows()).toEqual(["你的回報有 2 則新回覆，點此查看。", kind]);
    expect(t.button.disabled).toBe(false);
  });

  it("打開鈴鐺、清單還在載入就按：較早的舊結果不會蓋掉數字和清單", async () => {
    const t = setup();
    let release;
    t.net.held = new Promise(resolve => { release = resolve; });
    const oldBadge = t.refreshCareReminderBadge({ force: true });
    const oldList = t.openBell();
    await new Promise(resolve => setTimeout(resolve, 0)); // 舊查詢已送出（拍到未讀），還沒回來
    t.net.held = null;
    const done = t.readAll();
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await Promise.all([done, oldBadge, oldList]);
    expect(t.count()).toBe(2);
    expect(t.unreadRows()).toEqual(["你的回報有 2 則新回覆，點此查看。"]);
  });

  it.each([
    ["exam", { error: "speed_reading_exam_feature_disabled" }],
    ["quiz", { error: "daily_quiz_feature_disabled" }]
  ])("%s 在後台關閉時不算失敗，不跳提示", async (kind, error) => {
    const t = setup({ [kind]: error });
    await t.readAll();
    expect(t.alert).not.toHaveBeenCalled();
  });

  it("連線中斷（直接丟出例外）也會提示，按鈕可以再按", async () => {
    const t = setup();
    t.db.acknowledgeQuizNotification = vi.fn(async () => { throw new Error("斷線"); });
    await t.readAll();
    expect(t.alert.mock.calls[0][0]).toContain("小測驗");
    expect(t.unread.exam).toBe(false);
    expect(t.button.disabled).toBe(false);
  });
});
