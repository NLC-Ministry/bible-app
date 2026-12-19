import { describe, expect, it, vi } from "vitest";
import { createBootReporter } from "../js/performance/boot-beacon.mjs";

const buildId = "20261218090000";

function browser({ marks = {}, paint = [], ua = "Mozilla/5.0 (Windows NT 10.0)", touch = 0, now = 1500, loginMode, loginDisabled = false } = {}) {
  const navigator = {
    userAgent: ua,
    maxTouchPoints: touch,
    connection: { effectiveType: "4g" },
    sendBeacon: vi.fn(() => true)
  };
  const performance = {
    getEntriesByName: name => (marks[name] || []).map(startTime => ({ startTime })),
    getEntriesByType: type => type === "paint" ? paint : [],
    now: () => now
  };
  const loginGate = { classList: { contains: () => false } };
  const loginButton = { disabled: loginDisabled, classList: { contains: () => false }, dataset: { loginGateMode: loginMode } };
  const document = {
    getElementById: id => ({ "login-gate": loginGate, "btn-gate-nlc-login": loginButton })[id]
  };
  return { navigator, performance, document, matchMedia: () => ({ matches: true }) };
}

describe("boot beacon (#776)", () => {
  it("sends named milestones relative to navigation start and uses elapsed session-check time", () => {
    const env = browser({
      marks: {
        "boot:app-session-check-start": [80],
        "boot:app-session-check-done": [112.8, 590],
        "boot:snapshot-tab-rendered": [195],
        "boot:initial-data-load-done": [452.5],
        "boot:first-tab-rendered": [480.4]
      },
      paint: [{ name: "first-paint", startTime: 53 }, { name: "first-contentful-paint", startTime: 62.9 }],
      ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit Safari",
      touch: 5
    });
    const report = createBootReporter(env);
    report({ kind: "boot", buildId, loggedIn: true, token: "private" });
    report({ kind: "boot", buildId, loggedIn: true });
    expect(env.navigator.sendBeacon).toHaveBeenCalledTimes(1);
    const [url, body] = env.navigator.sendBeacon.mock.calls[0];
    expect(url).toBe("/api/perf/boot");
    expect(JSON.parse(body)).toEqual({
      kind: "boot", logged_in: true, snapshot_hit: true, device: "ios", standalone: true,
      build_id: buildId, effective_type: "4g", first_paint_ms: 63, session_check_ms: 33,
      login_ready_ms: null, first_tab_ms: 480, data_ready_ms: 453, snapshot_tab_ms: 195
    });
  });

  it("keeps missing measurements null and measures ranking separately from its entry", () => {
    const env = browser({ marks: { "boot:first-tab-rendered": [320], "boot:login-gate-shown": [135] }, loginMode: "sso" });
    env.navigator.connection.effectiveType = "unknown";
    const report = createBootReporter(env);
    report({ kind: "boot", buildId, loggedIn: false });
    report({ kind: "plan-ranking", buildId, loggedIn: true, rankingStartedAt: 1200 });
    report({ kind: "plan-ranking", buildId, loggedIn: true, rankingStartedAt: 1350 });
    const [boot, ranking] = env.navigator.sendBeacon.mock.calls.map(([, body]) => JSON.parse(body));
    expect(boot).toMatchObject({
      logged_in: false, snapshot_hit: false, effective_type: null, first_paint_ms: null,
      session_check_ms: null, login_ready_ms: 135, first_tab_ms: 320, data_ready_ms: null, snapshot_tab_ms: null
    });
    expect(ranking).toEqual({
      kind: "plan-ranking", logged_in: true, snapshot_hit: false, device: "desktop",
      standalone: true, build_id: buildId, effective_type: null, duration_ms: 300
    });
    expect(env.navigator.sendBeacon).toHaveBeenCalledTimes(2);
  });

  it("sends a single signed-out sample when the login button is ready before the first tab", () => {
    const marks = { "boot:login-gate-shown": [120.6] };
    const env = browser({ marks, loginMode: "sso" });
    const report = createBootReporter(env);
    report({ kind: "boot", buildId, loggedIn: false });
    marks["boot:first-tab-rendered"] = [400];
    report({ kind: "boot", buildId, loggedIn: false });

    expect(env.navigator.sendBeacon).toHaveBeenCalledTimes(1);
    expect(JSON.parse(env.navigator.sendBeacon.mock.calls[0][1])).toMatchObject({
      logged_in: false, login_ready_ms: 121, first_tab_ms: null
    });
  });

  it.each([["retry-sync", false], ["hub-continue", false], ["sso", true]])(
    "does not count a %s gate with disabled=%s as a ready login button", (loginMode, loginDisabled) => {
      const env = browser({
        marks: { "boot:login-gate-shown": [100], "boot:first-tab-rendered": [300] }, loginMode, loginDisabled
      });
      createBootReporter(env)({ kind: "boot", buildId, loggedIn: false });
      expect(JSON.parse(env.navigator.sendBeacon.mock.calls[0][1])).toMatchObject({ login_ready_ms: null, first_tab_ms: 300 });
    }
  );

  it("skips development, missing Beacon, and incomplete measurements", () => {
    const env = browser({ marks: { "boot:first-tab-rendered": [125000] } });
    const send = env.navigator.sendBeacon;
    const report = createBootReporter(env);
    report({ kind: "boot", buildId: null, loggedIn: true });
    report({ kind: "boot", buildId, loggedIn: true });
    report({ kind: "plan-ranking", buildId, loggedIn: true, rankingStartedAt: 1600 });
    expect(send).not.toHaveBeenCalled();
    delete env.navigator.sendBeacon;
    expect(() => report({ kind: "plan-ranking", buildId, loggedIn: true, rankingStartedAt: 1100 })).not.toThrow();
  });
});
