// @vitest-environment jsdom
// #811：簡答全部未作答、已完成計分的卷不列進批改名單；畫面要說明為什麼跳號，後台勾選要略過。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assignRange, isAssignable } from "../js/modules/exam-assign-rows.mjs";

vi.mock("../js/standalone-login.mjs", () => ({ launchStandaloneLogin: vi.fn(), renderStandaloneLoginCard: vi.fn(), useSignedInDataClient: vi.fn() }));
const { mountGradingWorkspace } = await import("../js/modules/grading.js");

const row = (id, seq) => ({ attemptId: id, seq, name: `會友${seq}`, shortTotal: 1, shortGraded: 0, shortQuestions: 1, attemptStatus: "submitted" });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const root = () => document.getElementById("grade-root");
let workspace;

async function open(data) {
  window.db = {
    getGradingWorkspace: vi.fn(async () => ({ success: true, data: { paper: { title: "測試卷" }, ...data } })),
    getGradingSheet: vi.fn(async () => ({ success: true, data: { rev: 0, examinee: {}, questions: [{ questionId: "q1", position: 1, points: 10, stem: "題目", response: "作答" }] } }))
  };
  workspace = mountGradingWorkspace({ paperId: "p1" });
  await flush();
}

beforeEach(() => { localStorage.clear(); document.body.innerHTML = '<div id="grade-root"></div>'; });
afterEach(() => { workspace?.destroy(); delete window.db; });

describe("批改頁名單", () => {
  it("有沒列出的卷：說明幾份、為什麼編號不連續", async () => {
    await open({ roster: [row("a2", 2)], hiddenBlankCount: 2 });
    const note = root().querySelector(".grade-roster__note").textContent;
    expect(note).toContain("另有 2 份簡答全部未作答");
    expect(note).toContain("編號可能不連續");
    expect(root().querySelector(".grade-roster > summary").textContent).toBe("名單（1）");
  });

  it("沒有略過、或伺服器還是舊版沒回這個欄位：不顯示說明", async () => {
    await open({ roster: [row("a1", 1)] });
    expect(root().querySelector(".grade-roster__note")).toBeNull();
  });

  it("跳到沒列出的頭尾號碼：送得出去，並說名單裡沒有這一份", async () => {
    await open({ roster: [row("a2", 2)], hiddenBlankCount: 2 });
    const form = root().querySelector("[data-g-jump]");
    for (const seq of ["1", "3"]) {
      form.querySelector("[data-g-jump-seq]").value = seq;
      expect(form.checkValidity(), seq).toBe(true);
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      expect(root().querySelector("[data-g-jump-msg]").textContent).toBe(`名單裡沒有第 ${seq} 份`);
    }
  });

  it("名下全都不用批：不要說成沒被指派", async () => {
    await open({ roster: [], hiddenBlankCount: 3 });
    expect(root().textContent).toContain("沒有需要批改的考卷。");
    expect(root().textContent).toContain("3 份簡答全部未作答");
    expect(root().textContent).not.toContain("沒有指派給你");
  });

  it("真的沒被指派：維持原本的說法", async () => {
    await open({ roster: [], hiddenBlankCount: 0 });
    expect(root().textContent).toContain("目前沒有指派給你批改的考卷。");
  });
});

describe("簡答指派的勾選", () => {
  const rows = [{ attemptId: "a" }, { attemptId: "b", blankGraded: true }, { attemptId: "c", blankGraded: false }, { attemptId: "d" }];

  it("範圍照整份清單的位置算，中間不用指派的略過、後面的不會往前遞補", () => {
    expect(assignRange(rows, 1, 3)).toEqual({ ids: new Set(["a", "c"]), skipped: 1 });
    expect(assignRange(rows, 2, 2)).toEqual({ ids: new Set(), skipped: 1 });
    expect(assignRange(rows, 3, 99)).toEqual({ ids: new Set(["c", "d"]), skipped: 0 });
  });

  it("全部都不用指派時一張都不選；舊版伺服器沒回欄位時全部可選", () => {
    expect(assignRange([rows[1]], 1, 5)).toEqual({ ids: new Set(), skipped: 1 });
    expect([{}, { blankGraded: false }, { blankGraded: true }].map(isAssignable)).toEqual([true, true, false]);
  });
});

describe("簡答指派畫面實際送出的卷", () => {
  const rows = ["a", "b", "c", "d"].map((id) => ({ attemptId: id, name: id, status: id === "b" ? "graded" : "submitted", blankGraded: id === "b" }));
  const change = (el) => el.dispatchEvent(new Event("change", { bubbles: true }));
  let host;
  let assign;

  beforeEach(async () => {
    vi.useFakeTimers();
    assign = vi.fn(async () => ({ success: true, data: { assigned: [], skipped: [] } }));
    window.db = {
      listGradableAttempts: vi.fn(async () => ({ success: true, data: rows })),
      searchGraderCandidates: vi.fn(async () => ({ success: true, data: [{ id: "g1", name: "批改甲" }] })),
      assignExamAttempts: assign
    };
    window.confirm = vi.fn(() => true);
    host = document.body.appendChild(document.createElement("div"));
    const { renderExamAssign } = await import("../js/modules/exam.js");
    await renderExamAssign(host, "p1");
    const search = host.querySelector("[data-ea-search]");
    search.value = "甲";
    search.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(300);
    host.querySelector("[data-ea-cand]").click();
  });
  afterEach(() => vi.useRealTimers());

  const submitted = async () => {
    host.querySelector("[data-ea-assign]").click();
    await vi.advanceTimersByTimeAsync(0);
    return assign.mock.calls.at(-1);
  };

  it("全部未作答的列標出來、不能勾", () => {
    const boxes = [...host.querySelectorAll("[data-ea-pick]")];
    expect(boxes.map((box) => box.disabled)).toEqual([false, true, false, false]);
    expect(boxes[1].closest("tr").textContent).toContain("全部未作答");
    expect(host.textContent).toContain("其中 1 位簡答全部未作答");
  });

  it("全選：不含全部未作答的卷，也不會跳出「強制改派」", async () => {
    const all = host.querySelector("[data-ea-all]");
    all.checked = true;
    change(all);
    expect(await submitted()).toEqual(["p1", ["a", "c", "d"], "g1", false]);
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it("選第 1～3 列：略過中間那份，第 3 列還是 c", async () => {
    host.querySelector("[data-ea-range-start]").value = "1";
    host.querySelector("[data-ea-range-end]").value = "3";
    host.querySelector("[data-ea-range-pick]").click();
    expect([...host.querySelectorAll("[data-ea-pick]")].map((box) => box.checked)).toEqual([true, false, true, false]);
    expect(await submitted()).toEqual(["p1", ["a", "c"], "g1", false]);
  });
});
