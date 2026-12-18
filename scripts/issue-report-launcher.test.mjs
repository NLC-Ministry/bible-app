// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { isAppShellVisible } from "../js/boot-navigation.mjs";

const app = readFileSync("js/app.js", "utf8");
const launcherImports = import.meta.glob("../js/modules/issue-report-launcher.js");

function appLoaders(loaders) {
  const start = app.indexOf("const MODULE_LOAD_RETRY_DELAYS_MS");
  const end = app.indexOf("// ─── 計畫資格", start);
  return new Function("LAZY_MODULE_LOADERS", "isAppShellVisible", "moduleCache", `
    const appVersionWatcher = { check: async () => {} };
    ${app.slice(start, end)}
    return {
      loadModule,
      openIssueReport: typeof openIssueReport === "function" ? openIssueReport : undefined,
      schedulePlanPrewarm: typeof schedulePlanPrewarm === "function" ? schedulePlanPrewarm : undefined,
    };
  `)(loaders, isAppShellVisible, {});
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let dispose;

beforeEach(() => {
  document.body.innerHTML = '<div id="login-gate" class="hidden"></div><div class="app-layout"></div>';
  vi.stubGlobal("db", { fetchIssueThreadUnread: vi.fn(async () => ({ total: 0, error: null })) });
  vi.stubGlobal("showToast", vi.fn());
  vi.stubGlobal("renderIcon", vi.fn(() => ""));
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("app lazy modules", () => {
  it("shares the same import and initialization across concurrent callers", async () => {
    const imported = Promise.withResolvers();
    const loader = vi.fn(() => imported.promise);
    const { loadModule } = appLoaders({ plan: loader });
    const first = loadModule("plan");
    const second = loadModule("plan");
    const initialized = Promise.withResolvers();
    const mod = { init: vi.fn(() => initialized.promise) };
    imported.resolve(mod);
    await tick();
    expect(loader).toHaveBeenCalledOnce();
    expect(mod.init).toHaveBeenCalledOnce();
    const finished = vi.fn();
    first.then(finished);
    await tick();
    expect(finished).not.toHaveBeenCalled();
    initialized.resolve();
    expect(await Promise.all([first, second])).toEqual([mod, mod]);
  });

  it("retries a module after initialization failed without caching the failed module", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { init: vi.fn(() => { throw new Error("initialization failed"); }) };
    const working = { init: vi.fn() };
    const loader = vi.fn().mockResolvedValue(broken);
    const { loadModule } = appLoaders({ plan: loader });
    const first = expect(loadModule("plan")).rejects.toMatchObject({ code: "MODULE_LOAD_FAILED" });
    await vi.runAllTimersAsync();
    await first;
    loader.mockResolvedValue(working);
    await expect(loadModule("plan")).resolves.toBe(working);
    expect(working.init).toHaveBeenCalledOnce();
  });

  it("waits for the app shell before prewarming both plan chunks once", async () => {
    const gate = document.getElementById("login-gate");
    gate.classList.remove("hidden");
    const plan = vi.fn(async () => ({}));
    const team = vi.fn(async () => ({}));
    const { schedulePlanPrewarm } = appLoaders({ plan, "team-registration": team });
    expect(schedulePlanPrewarm).toBeTypeOf("function");
    schedulePlanPrewarm();
    await tick();
    expect(plan).not.toHaveBeenCalled();
    expect(team).not.toHaveBeenCalled();
    gate.classList.add("hidden");
    window.dispatchEvent(new Event("app:shell-shown"));
    window.dispatchEvent(new Event("app:shell-shown"));
    await tick();
    expect(plan).toHaveBeenCalledOnce();
    expect(team).toHaveBeenCalledOnce();
  });

  it("merges requests before and during mounting, and consumes the latest explicit tab once", async () => {
    const imported = Promise.withResolvers();
    const loader = vi.fn(() => imported.promise);
    const { openIssueReport } = appLoaders({ "issue-report-ui": loader });
    expect(openIssueReport).toBeTypeOf("function");
    const requests = [openIssueReport({ tab: "auto" }), openIssueReport({ tab: "my-reports" })];
    expect(requests[0]).toBe(requests[1]);
    const mountIssueReportUi = vi.fn();
    imported.resolve({ mountIssueReportUi });
    await tick();
    expect(loader).toHaveBeenCalledOnce();
    expect(mountIssueReportUi).toHaveBeenCalledOnce();
    const { initialOpen, onReady } = mountIssueReportUi.mock.calls[0][0];
    expect(initialOpen).toEqual({ tab: "my-reports" });
    requests.push(openIssueReport({ tab: "auto" }));
    const open = vi.fn();
    onReady(open);
    await Promise.all(requests);
    expect(open).toHaveBeenCalledExactlyOnceWith({ tab: "my-reports" });
    await openIssueReport({ tab: "form" });
    expect(open).toHaveBeenLastCalledWith({ tab: "form" });
  });
});

describe("issue report launcher", () => {
  async function mount(open = vi.fn()) {
    const loadLauncher = launcherImports["../js/modules/issue-report-launcher.js"];
    expect(loadLauncher).toBeTypeOf("function");
    const { mountIssueReportLauncher } = await loadLauncher();
    const launcher = mountIssueReportLauncher(open);
    dispose = launcher.dispose;
    return document.querySelector("#issue-report-launcher button");
  }

  it("stays hidden behind the login gate and refreshes immediately once shown", async () => {
    const gate = document.getElementById("login-gate");
    gate.classList.remove("hidden");
    window.db.fetchIssueThreadUnread.mockResolvedValue({ total: 12, error: null });
    const button = await mount();
    expect(button.closest("[hidden]")).not.toBeNull();
    expect(window.db.fetchIssueThreadUnread).not.toHaveBeenCalled();
    gate.classList.add("hidden");
    await tick();
    expect(button.closest("[hidden]")).toBeNull();
    expect(window.db.fetchIssueThreadUnread).toHaveBeenCalledOnce();
    expect(button.getAttribute("aria-label")).toContain("12 則未讀回覆");
    expect(button.querySelector(".issue-report-fab-badge").textContent).toBe("9+");

    window.db.fetchIssueThreadUnread.mockResolvedValue({ total: 0, error: new Error("offline") });
    window.dispatchEvent(new Event("focus"));
    await tick();
    expect(button.getAttribute("aria-label")).toContain("12 則未讀回覆");
    dispose();
    expect(button.isConnected).toBe(false);
    window.dispatchEvent(new Event("focus"));
    expect(window.db.fetchIssueThreadUnread).toHaveBeenCalledTimes(2);
  });

  it("shows loading, restores the button on offline failure, and retries", async () => {
    const imported = Promise.withResolvers();
    const mountIssueReportUi = vi.fn()
      .mockImplementationOnce(() => { throw new Error("offline"); })
      .mockImplementationOnce(({ onReady }) => onReady(vi.fn()));
    const { openIssueReport } = appLoaders({ "issue-report-ui": () => imported.promise });
    const open = vi.fn(openIssueReport);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const button = await mount(open);
    button.click();
    expect(open).toHaveBeenCalledExactlyOnceWith({ tab: "auto" });
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(window.renderIcon).toHaveBeenLastCalledWith("loader", expect.anything());
    imported.resolve({ mountIssueReportUi });
    await tick();
    expect(button.disabled).toBe(false);
    expect(button.hasAttribute("aria-busy")).toBe(false);
    expect(window.showToast).toHaveBeenCalledWith("目前離線，連上網路後就能打開回報");
    button.click();
    expect(open).toHaveBeenCalledTimes(2);
    await tick();
    expect(mountIssueReportUi).toHaveBeenCalledTimes(2);
  });
});

describe("offline report replay", () => {
  it("registers one online listener, merges flushes, and retries after session recovery", async () => {
    vi.resetModules();
    const blocks = await import("../components/issue-report/IssueReportBlocks.ts");
    const saved = [{ id: "pending", kind: "new_report", description: "A queued report" }];
    const readQueue = vi.spyOn(blocks.OfflineQueue.prototype, "getAll").mockResolvedValue(saved);
    const deleteReport = vi.spyOn(blocks.OfflineQueue.prototype, "delete").mockResolvedValue(undefined);
    const first = Promise.withResolvers();
    const insert = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce({ error: null });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const listen = vi.spyOn(window, "addEventListener");
    vi.stubGlobal("state", { supabase: { from: () => ({ insert }) } });
    try {
      blocks.initOfflineReportSync();
      blocks.initOfflineReportSync();
      expect(listen.mock.calls.filter(([event]) => event === "online")).toHaveLength(1);
      expect(blocks.flushOfflineReports).toBeTypeOf("function");
      const running = blocks.flushOfflineReports();
      expect(blocks.flushOfflineReports()).toBe(running);
      const start = app.indexOf('window.addEventListener("online", async () => {');
      const end = app.indexOf("// ── Background pre-warm", start);
      const auth = { isLoggedIn: () => true };
      const db = { syncNlcSessionWithSupabase: vi.fn(), loadUserData: vi.fn() };
      const testWindow = { db, addEventListener: vi.fn() };
      const state = { readerState: {}, offlineMode: true };
      const flush = vi.fn(blocks.flushOfflineReports);
      new Function("window", "state", "auth", "db", "appRouter", "moduleCache", app.slice(start, end))(
        testWindow, state, auth, db, {}, { "issue-report-launcher": { flushOfflineReports: flush } }
      );
      await testWindow.addEventListener.mock.calls[0][1]();
      expect(db.syncNlcSessionWithSupabase).toHaveBeenCalledExactlyOnceWith(true);
      const afterLogin = flush.mock.results[0].value;
      await tick();
      expect(readQueue).toHaveBeenCalledOnce();
      expect(insert).toHaveBeenCalledOnce();
      first.resolve({ error: new Error("session not ready") });
      await afterLogin;
      expect(insert).toHaveBeenCalledTimes(2);
      expect(deleteReport).toHaveBeenCalledExactlyOnceWith("pending");
    } finally {
      for (const [event, handler] of listen.mock.calls) {
        if (event === "online") window.removeEventListener(event, handler);
      }
    }
  });
});
