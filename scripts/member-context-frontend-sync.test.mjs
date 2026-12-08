import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { orgForDisplay, serverOrgFromProfile } from "../js/data/profile-org-display.mjs";

const dbSource = fs.readFileSync("js/db.js", "utf8");
const authSource = fs.readFileSync("js/auth.js", "utf8");
const stateSource = fs.readFileSync("js/state.js", "utf8");
const profileSource = fs.readFileSync("js/modules/profile.js", "utf8");

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  if (start === -1) throw new Error(`Could not find ${signature}`);
  const bodyStart = source.indexOf("{", start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`Could not extract ${signature}`);
}

function extractConst(source, signature) {
  const start = source.indexOf(signature);
  if (start === -1) throw new Error(`Could not find ${signature}`);
  const braceStart = source.indexOf("{", start);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(start, index + 1) + ";";
  }
  throw new Error(`Could not extract ${signature}`);
}

function loadApplyNlcProfile(state) {
  const method = extractFunction(dbSource, "applyNlcProfile(profile, lockedFields = null) {")
    .replace("applyNlcProfile(profile, lockedFields = null)", "function applyNlcProfile(profile, lockedFields = null)");
  return new Function("state", "getDisplayName", "getRoleDefinition", "serverOrgFromProfile", `return (${method});`)(
    state,
    profile => String(profile.name || "").trim(),
    roleId => roleId ? { id: roleId, code: "member", label: "一般組員" } : null,
    serverOrgFromProfile
  );
}

// paintProfileIdentityChrome() no longer touches role/leadership text directly
// (that moved to the "個人資訊" subpage, see renderPersonalInfoSubpage) — the
// role-vs-leadership precedence logic itself now lives in computeRoleDisplay(),
// so these tests exercise that function directly instead of the DOM side effect.
function computeRole({ user, memberHubManaged }) {
  const getLeadershipDisplayLabel = new Function(
    "isMemberHubManagedProfile",
    `return (${extractFunction(profileSource, "function getLeadershipDisplayLabel(user) {")});`
  )(() => memberHubManaged);
  const roleDisplayNames = extractConst(profileSource, "const ROLE_DISPLAY_NAMES = {");
  const computeRoleDisplay = new Function(
    "getUserRoleCode",
    "getRoleDefinition",
    "getLeadershipDisplayLabel",
    `${roleDisplayNames}\nreturn (${extractFunction(profileSource, "function computeRoleDisplay(user) {")});`
  )(
    u => u?.role_definition?.code || "member",
    role => user?.role_definition?.code === role ? user.role_definition : null,
    getLeadershipDisplayLabel
  );
  return computeRoleDisplay(user);
}

describe("member context frontend sync metadata", () => {
  it("copies Member Hub sync metadata into currentUser", () => {
    for (const field of [
      "member_context_synced_at",
      "member_context_sync_attempted_at",
      "member_context_sync_status",
      "member_context_sync_error",
      "member_context_contract_version",
      "member_context_membership_lifecycle_state",
      "member_context_placement_state",
      "member_context_placement_workflow_state",
      "member_context_has_required_placement",
      "member_context_required_action",
      "member_context_required_action_url"
    ]) expect(dbSource).toContain(`state.currentUser.${field} = profile.${field} || ""`);
  });

  it("preserves the synchronized profile in the NLC cache", () => {
    expect(dbSource).toMatch(/localStorage\.setItem\("nlc_supabase_profile",\s*JSON\.stringify\(payload\.profile\)\)/);
  });

  it("forces a fresh Edge session on manual refresh without also forcing a Logto token refresh", () => {
    // `force` bypasses the local edge-session cache so a fresh member_context
    // comes back from nlc-session; it must NOT also force auth to refresh an
    // already-valid Logto token. That coupling used to mean any forced
    // resync — including now-automatic background retries, not just this
    // manual refresh — could turn a single flaky-network hiccup into a full
    // silent logout. See getValidAccessToken's own force_refresh_without_
    // refresh_token fallback for the related token-layer safety net.
    expect(dbSource).toContain("auth.getValidAccessToken(false)");
    expect(dbSource).not.toContain("auth.getValidAccessToken(force)");
    expect(profileSource).toContain("await db.syncNlcSessionWithSupabase(true)");
    expect(dbSource).toContain("if (!force && cachedExpiresAt > Date.now() + 60000)");
  });

  it("keeps a valid token when force refresh has no refresh token", () => {
    expect(authSource).toContain("force_refresh_without_refresh_token");
    expect(authSource).toMatch(/return\s+token/);
  });

  it("initializes Member Hub sync metadata for fresh state", () => {
    for (const field of [
      "member_context_synced_at",
      "member_context_sync_attempted_at",
      "member_context_sync_status",
      "member_context_sync_error"
    ]) {
      expect(stateSource).toContain(`${field}: ""`);
      expect(authSource).toContain(`${field}: ""`);
    }
  });

  it("copies role UUID and leadership identity projection into currentUser", () => {
    const state = { currentUser: {} };
    const assignments = [{ assignmentId: "assignment-1", identityKey: "church_pastor" }];
    loadApplyNlcProfile(state).call({ refreshRoleDependentUI() {} }, {
      id: "profile-1",
      role_id: "member-id",
      role_definition: { id: "member-id", code: "member", label: "一般組員" },
      member_context_leadership_display_label: "教會牧者",
      member_context_leadership_primary_assignment_id: "assignment-1",
      member_context_leadership_assignments: assignments
    });
    expect(state.currentUser.role_id).toBe("member-id");
    expect(state.currentUser.role_definition.code).toBe("member");
    expect(state.currentUser.member_context_leadership_display_label).toBe("教會牧者");
    expect(state.currentUser.member_context_leadership_assignments).toBe(assignments);
  });

  it("keeps the remembered org on currentUser but shows the server's blank pastoral zone (#711)", () => {
    const state = { currentUser: {} };
    const apply = loadApplyNlcProfile(state);
    const ctx = { refreshRoleDependentUI() {} };
    apply.call(ctx, { id: "profile-1", great_region: "北區", pastoral_zone: "士林", small_group: "喜樂小組" });
    apply.call(ctx, { id: "profile-1", great_region: "", pastoral_zone: "", small_group: "" });
    expect(state.currentUser.pastoral_zone).toBe("士林");
    expect(orgForDisplay(state.currentUser)).toEqual({ great_region: "", pastoral_zone: "", small_group: "" });
  });

  it("keeps the last server org when a payload carries no org fields (#711)", () => {
    const state = { currentUser: {} };
    const apply = loadApplyNlcProfile(state);
    const ctx = { refreshRoleDependentUI() {} };
    apply.call(ctx, { id: "profile-1", great_region: "北區", pastoral_zone: "士林", small_group: "" });
    apply.call(ctx, { id: "profile-1", name: "小明" });
    expect(orgForDisplay(state.currentUser).pastoral_zone).toBe("士林");
  });

  it("renders the authoritative Hub display label first", () => {
    expect(computeRole({
      user: { role_definition: { code: "group_leader", label: "小組長" }, member_context_leadership_display_label: "牧區同工" },
      memberHubManaged: true
    }).roleLabel).toBe("牧區同工");
  });

  it("renders 一般組員 for a Hub-managed user without a leadership label", () => {
    expect(computeRole({
      user: { role_definition: { code: "group_leader", label: "小組長" }, member_context_leadership_display_label: "" },
      memberHubManaged: true
    }).roleLabel).toBe("一般組員");
  });

  it("renders the linked role definition label for a non-Hub session", () => {
    expect(computeRole({
      user: { role_definition: { code: "group_leader", label: "小組長" }, member_context_leadership_display_label: "" },
      memberHubManaged: false
    }).roleLabel).toBe("小組長");
  });
});
