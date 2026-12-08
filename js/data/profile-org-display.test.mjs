import { describe, expect, it } from "vitest";
import { orgForDisplay, serverOrgFromProfile } from "./profile-org-display.mjs";

describe("serverOrgFromProfile (#711)", () => {
  it("keeps the server's blank values instead of treating them as missing", () => {
    expect(serverOrgFromProfile({ great_region: "", pastoral_zone: null, small_group: "" })).toEqual({
      great_region: "",
      pastoral_zone: "",
      small_group: ""
    });
  });

  it("trims the server's values", () => {
    expect(serverOrgFromProfile({ great_region: " 北區 ", pastoral_zone: "士林", small_group: "喜樂小組" })).toEqual({
      great_region: "北區",
      pastoral_zone: "士林",
      small_group: "喜樂小組"
    });
  });

  it("returns null when the payload carries no org field at all", () => {
    expect(serverOrgFromProfile({ id: "u1", name: "小明" })).toBeNull();
    expect(serverOrgFromProfile(null)).toBeNull();
  });
});

describe("orgForDisplay (#711)", () => {
  it("shows the server's blank pastoral zone even when the device still remembers an old one", () => {
    const user = {
      great_region: "北區",
      pastoral_zone: "士林",
      small_group: "喜樂小組",
      server_org: { great_region: "", pastoral_zone: "", small_group: "" }
    };
    expect(orgForDisplay(user)).toEqual({ great_region: "", pastoral_zone: "", small_group: "" });
  });

  it("falls back to the remembered values before any server profile arrived", () => {
    const user = { great_region: "北區", pastoral_zone: "士林", small_group: "" };
    expect(orgForDisplay(user)).toEqual({ great_region: "北區", pastoral_zone: "士林", small_group: "" });
  });

  it("handles a missing user", () => {
    expect(orgForDisplay(null)).toEqual({ great_region: "", pastoral_zone: "", small_group: "" });
  });
});
