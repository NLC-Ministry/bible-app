// @vitest-environment jsdom
// #789：首頁的登入卡。會員中心查無此人／資料讀不到的人，有開放中的考試時可以直接進入測驗。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLoginGateView } from "../js/login-onboarding-gate.mjs";
import { renderLoginExamEntry } from "../js/login-exam-entry.mjs";

const html = readFileSync("index.html", "utf8");
const loginCard = html.slice(html.indexOf('<div class="login-gate hidden" id="login-gate">'), html.indexOf("<!-- Verse Note Editor Mount Root"));
const open = { paperId: "p 1", headline: "期末<b>測驗</b>", canEnter: true, myAttemptStatus: null };

const gate = () => document.getElementById("login-gate");
const entry = () => document.querySelector("[data-login-exam-entry]");
const links = () => [...entry().querySelectorAll("a")];
const show = (reason, hasTokens = true) => applyLoginGateView({
  block: reason ? { reason } : null,
  hasTokens,
  loginGate: gate(),
  buttonEl: document.getElementById("btn-gate-nlc-login")
});
const settle = () => new Promise((resolve) => setTimeout(resolve));

let exams;
beforeEach(() => {
  document.body.innerHTML = loginCard;
  exams = [open];
  window.auth = { isLoggedIn: () => true };
  window.state = { currentProfileId: "me" };
  window.db = {
    useNlcDataClient: vi.fn(),
    getExamHomeExams: vi.fn(async () => ({ data: exams, error: null }))
  };
});
afterEach(() => {
  delete window.auth;
  delete window.state;
  delete window.db;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("登入卡上的「直接進入測驗」", () => {
  it.each(["member_not_registered", "member_context_unavailable"])("%s：有開放中的考試就出現", async (reason) => {
    show(reason);
    await settle();
    expect(entry().classList.contains("hidden")).toBe(false);
    expect(links().map((a) => a.textContent)).toEqual(["直接進入測驗"]);
    expect(links()[0].getAttribute("href")).toBe("exam.html?paper=p%201&return=%2F");
    expect(entry().querySelector("p").textContent).toContain("期末<b>測驗</b>");
    // 先換成帶登入票的 client 才查，不然每次都查不到
    expect(window.db.useNlcDataClient.mock.invocationCallOrder[0])
      .toBeLessThan(window.db.getExamHomeExams.mock.invocationCallOrder[0]);
  });

  it("還沒交卷的作答：可以回去接著考", async () => {
    exams = [{ ...open, canEnter: false, myAttemptStatus: "in_progress" }];
    show("member_not_registered");
    await settle();
    expect(links()).toHaveLength(1);
    expect(entry().textContent).toContain("還沒交卷");
  });

  it("還沒開放、已交卷：不出現", async () => {
    exams = [{ ...open, canEnter: false }, { ...open, canEnter: false, myAttemptStatus: "submitted" }];
    show("member_not_registered");
    await settle();
    expect(entry().classList.contains("hidden")).toBe(true);
  });

  it.each([["停用的帳號", "inactive_membership", true], ["沒登入的人", null, false], ["其他原因", "something_else", true]])(
    "%s：不出現，也不查考試", async (_name, reason, hasTokens) => {
      show(reason, hasTokens);
      await settle();
      expect(entry().classList.contains("hidden")).toBe(true);
      expect(window.db.getExamHomeExams).not.toHaveBeenCalled();
    });

  it("查到一半換成別張卡：晚到的結果不會畫上去", async () => {
    let finish;
    window.db.getExamHomeExams = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    show("member_context_unavailable");
    show("inactive_membership");
    finish({ data: [open] });
    await settle();
    expect(entry().classList.contains("hidden")).toBe(true);
    expect(links()).toHaveLength(0);
  });

  it("查詢失敗：安靜略過，原本的卡照常可用", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    window.db.getExamHomeExams = vi.fn(async () => { throw new Error("boom"); });
    show("member_not_registered");
    await settle();
    expect(entry().classList.contains("hidden")).toBe(true);
    expect(document.getElementById("btn-gate-nlc-login").textContent).toBe("去註冊");
  });

  it("沒有登入卡的頁面（考試頁）：什麼都不做", async () => {
    await expect(renderLoginExamEntry(null, { visible: true })).resolves.toBeUndefined();
  });
});
