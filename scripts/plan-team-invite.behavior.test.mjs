import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import * as helpers from "../js/modules/plan-team-navigation-helpers.mjs";

const A = { id: "a", name: "A 計畫" };
const B = { id: "b", name: "B 計畫" };
const C = { id: "c", name: "C 計畫" };
const noMatch = { success: false, error: { code: "P0001", message: "team_invite_not_found" }, message: "未找到" };

describe("team tab visibility", () => {
  it.each([
    ["joined", false, true], ["joined", true, true],
    ["none", false, true], ["none", true, false],
    ["error", false, true], ["error", true, true]
  ])("handles %s when ended = %s", (status, ended, visible) => {
    expect(helpers.shouldShowReadingTeamTab(status, ended)).toBe(visible);
  });
});

describe("invite code search", () => {
  const search = joinTeam => helpers.findReadingTeamByInvite({
    currentPlan: A, plans: [B, A, C], getPlanId: plan => plan.id, joinTeam
  });

  it("starts with the current plan, deduplicates and continues on the original not-found code", async () => {
    const result = { success: true, data: { division: 6 } };
    const joinTeam = vi.fn().mockResolvedValueOnce(noMatch).mockResolvedValueOnce(result);
    await expect(search(joinTeam)).resolves.toEqual({ plan: B, result });
    expect(joinTeam.mock.calls).toEqual([[A], [B]]);
  });

  it("recognizes the not-found code in the shape nlc-data returns in production", async () => {
    const result = { success: true, data: { division: 3 } };
    const joinTeam = vi.fn()
      .mockResolvedValueOnce({ success: false, error: { error: "team_invite_not_found", code: "P0001" } })
      .mockResolvedValueOnce(result);
    await expect(search(joinTeam)).resolves.toEqual({ plan: B, result });
  });

  it("stops at a different server or network error even if the display text looks like a miss", async () => {
    const error = { success: false, error: { message: "already_in_other_team" }, message: "找不到這組邀請碼" };
    const joinTeam = vi.fn().mockResolvedValueOnce(noMatch).mockResolvedValueOnce(error);
    await expect(search(joinTeam)).resolves.toEqual({ plan: B, result: error });
    expect(joinTeam.mock.calls).toEqual([[A], [B]]);
  });
});

describe("invite form", () => {
  it("blocks repeated submissions and closes before opening the matched plan and division", async () => {
    const dom = new JSDOM('<form><input name="inviteCode" value=" code "><button type="submit">加入</button><p role="alert" hidden></p></form>');
    const form = dom.window.document.querySelector("form");
    const submit = () => form.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    let resolveJoin;
    const joinTeam = vi.fn(() => new Promise(resolve => { resolveJoin = resolve; }));
    const actions = [];
    const showSuccess = vi.fn();
    helpers.bindReadingTeamInviteForm(form, {
      currentPlan: A, joinTeam,
      close: () => actions.push("close"),
      openTeam: async (plan, division) => { actions.push([plan, division]); return "同行隊"; },
      showSuccess
    });
    submit();
    submit();
    expect(form.querySelector("button").disabled).toBe(true);
    expect(joinTeam.mock.calls).toEqual([["CODE", A]]);
    resolveJoin({ success: true, plan: B, result: { data: { division: 6 } } });
    await vi.waitFor(() => expect(actions).toEqual(["close", [B, 6]]));
    expect(showSuccess).toHaveBeenCalledWith("已成功加入「B 計畫」的「同行隊」團隊！");
    expect(form.querySelector("button").disabled).toBe(false);
    dom.window.close();
  });

  it("keeps the form open with the retry message if plan enrollment failed", async () => {
    const dom = new JSDOM('<form><input name="inviteCode" value="CODE"><button type="submit">加入</button><p role="alert" hidden></p></form>');
    const form = dom.window.document.querySelector("form");
    const message = "已加入團隊，但無法自動加入對應讀經計畫。請重新整理後再試。";
    const close = vi.fn();
    const openTeam = vi.fn();
    const showSuccess = vi.fn();
    helpers.bindReadingTeamInviteForm(form, {
      joinTeam: async () => ({ success: false, message }), close, openTeam, showSuccess
    });
    form.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(form.querySelector("[role='alert']").textContent).toBe(message));
    expect(form.querySelector("[role='alert']").hidden).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(openTeam).not.toHaveBeenCalled();
    expect(showSuccess).not.toHaveBeenCalled();
    dom.window.close();
  });
});
