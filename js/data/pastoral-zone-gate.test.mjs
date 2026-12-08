import { describe, expect, it, vi } from "vitest";
import {
  PASTORAL_ZONE_DEFAULT_MESSAGE,
  isAwaitingMemberHubReview,
  isPastoralZoneRequiredError,
  pastoralZoneRequiredMessage,
  retryAfterMemberHubSync
} from "./pastoral-zone-gate.mjs";

const pendingUser = { pastoral_zone: "", member_context_required_action: "await_membership_review" };

describe("isAwaitingMemberHubReview (#754)", () => {
  it("is true only while Member Hub is reviewing the membership or placement", () => {
    expect(isAwaitingMemberHubReview(pendingUser)).toBe(true);
    expect(isAwaitingMemberHubReview({ member_context_required_action: "await_placement_review" })).toBe(true);
    for (const action of ["complete_profile", "request_placement", "submit_membership", "none", "", undefined]) {
      expect(isAwaitingMemberHubReview({ member_context_required_action: action })).toBe(false);
    }
    expect(isAwaitingMemberHubReview(null)).toBe(false);
  });
});

describe("pastoralZoneRequiredMessage (#754)", () => {
  it("tells a member under review to wait and then sync — not to go fill in a pastoral zone", () => {
    const message = pastoralZoneRequiredMessage(pendingUser);
    expect(message).toContain("審核");
    expect(message).toContain("同步");
    expect(message).not.toContain("完成牧區設定");
  });

  it("keeps the fill-in-Member-Hub sentence for everyone else", () => {
    expect(pastoralZoneRequiredMessage({ member_context_required_action: "request_placement" })).toBe(PASTORAL_ZONE_DEFAULT_MESSAGE);
    expect(pastoralZoneRequiredMessage(null)).toBe(PASTORAL_ZONE_DEFAULT_MESSAGE);
    expect(PASTORAL_ZONE_DEFAULT_MESSAGE).toContain("會員中心");
  });
});

describe("isPastoralZoneRequiredError", () => {
  it("matches the server code in message/details or a bare string", () => {
    expect(isPastoralZoneRequiredError({ message: "plan_requires_pastoral_zone" })).toBe(true);
    expect(isPastoralZoneRequiredError({ details: "x plan_requires_pastoral_zone" })).toBe(true);
    expect(isPastoralZoneRequiredError("plan_requires_pastoral_zone")).toBe(true);
    expect(isPastoralZoneRequiredError({ message: "reading_team_full" })).toBe(false);
    expect(isPastoralZoneRequiredError(null)).toBe(false);
  });
});

describe("retryAfterMemberHubSync (#754)", () => {
  const blocked = { success: false, error: { message: "plan_requires_pastoral_zone" } };

  it("re-syncs Member Hub and retries once when the sync brings a pastoral zone (approved but stale copy)", async () => {
    const user = { pastoral_zone: "" };
    const run = vi.fn().mockResolvedValueOnce(blocked).mockResolvedValueOnce({ success: true });
    const sync = vi.fn(async () => { user.pastoral_zone = "南港"; });
    const result = await retryAfterMemberHubSync(run, { sync, getUser: () => user });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ success: true });
  });

  it("does not retry when the sync still has no pastoral zone", async () => {
    const run = vi.fn().mockResolvedValue(blocked);
    const sync = vi.fn(async () => {});
    const result = await retryAfterMemberHubSync(run, { sync, getUser: () => pendingUser });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toBe(blocked);
  });

  it("returns the first result when the sync fails", async () => {
    const run = vi.fn().mockResolvedValue(blocked);
    const sync = vi.fn(async () => { throw new Error("offline"); });
    expect(await retryAfterMemberHubSync(run, { sync, getUser: () => ({ pastoral_zone: "南港" }) })).toBe(blocked);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never syncs for any other outcome", async () => {
    const sync = vi.fn();
    const ok = { success: true };
    const full = { success: false, error: { message: "reading_team_full" } };
    expect(await retryAfterMemberHubSync(async () => ok, { sync, getUser: () => ({}) })).toBe(ok);
    expect(await retryAfterMemberHubSync(async () => full, { sync, getUser: () => ({}) })).toBe(full);
    expect(sync).not.toHaveBeenCalled();
  });
});
