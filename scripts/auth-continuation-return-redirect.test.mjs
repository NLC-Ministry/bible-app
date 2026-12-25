import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const auth = readFileSync("js/auth.js", "utf8");
const examEntry = readFileSync("js/exam-entry.js", "utf8");
const gradeEntry = readFileSync("js/grade-entry.js", "utf8");
const grading = readFileSync("js/modules/grading.js", "utf8");

// Regression: exam-entry.js/grade-entry.js used to redirect to
// `/?return=<back>` when not logged in, and the auth_continuation system's
// returnTo (the mechanism actually designed for "come back here after
// login") was written on login-initiation but never read back in
// handleCallback() — so every login, everywhere, always landed on the bare
// app root instead of wherever the user actually was.
describe("login continuation actually returns the user to where they were", () => {
  it("handleCallback() reads the stored continuation and redirects to returnTo when it differs from the current page", () => {
    const idx = auth.indexOf("async handleCallback()");
    expect(idx).toBeGreaterThan(-1);
    const body = auth.slice(idx, auth.indexOf("\n  },", idx));
    expect(body).toContain("parseAuthContinuation(this._getFlowItem(this.keys.continuation))");
    expect(body).toContain("window.location.replace(returnTo)");
  });

  it("no file still builds the dead ?return= query param that nothing reads", () => {
    for (const [name, source] of [["auth.js", auth], ["exam-entry.js", examEntry], ["grade-entry.js", gradeEntry], ["grading.js", grading]]) {
      expect(source, name).not.toMatch(/\/\?return=/);
    }
  });

  // 登入本身（回到同一頁、只啟動一次、LINE）實際跑過：standalone-login.behavior.test.mjs（#789）。
  it("exam-entry.js and grade-entry.js sign in through ensureStandaloneLogin before loading anything", () => {
    for (const [name, source] of [["exam-entry.js", examEntry], ["grade-entry.js", gradeEntry]]) {
      const signIn = source.indexOf("if (!await ensureStandaloneLogin({ boot })) return;");
      expect(signIn, name).toBeGreaterThan(-1);
      expect(source.indexOf("loadUserData(true"), name).toBeGreaterThan(signIn);
      expect(source, name).not.toContain("startInteractiveLogin");
    }
  });

  it("grading.js's re-login banner uses the same launcher instead of a raw redirect", () => {
    const idx = grading.indexOf("[data-g-relogin]");
    expect(idx).toBeGreaterThan(-1);
    const body = grading.slice(idx, idx + 400);
    expect(body).toContain("await launchStandaloneLogin()");
  });
});
