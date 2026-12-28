/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authLaunch } from "../js/auth-launch.mjs";
import { createAuthContinuation } from "../js/auth-continuation.mjs";

describe("auth-launch boundary", () => {
  const originalNavigator = globalThis.navigator;
  const originalLocation = window.location.href;

  function setUserAgent(userAgent) {
    Object.defineProperty(window, "navigator", {
      configurable: true,
      value: {
        ...originalNavigator,
        userAgent
      }
    });
  }

  beforeEach(() => {
    window.auth = {
      showEmbeddedBrowserAuthDialog: vi.fn(),
      startInteractiveLogin: vi.fn().mockResolvedValue(true)
    };
  });

  afterEach(() => {
    window.history.replaceState({}, "", originalLocation);
    Object.defineProperty(window, "navigator", {
      configurable: true,
      value: originalNavigator
    });
    delete window.auth;
    vi.clearAllMocks();
  });

  it("routes embedded browsers to bridge dialog", async () => {
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Line/14.12.0");

    const continuation = createAuthContinuation({ intent: "login", returnTo: "/member" });

    const started = await authLaunch.startInteractiveAuth(continuation);

    expect(started).toBe(true);
    expect(window.auth.showEmbeddedBrowserAuthDialog).toHaveBeenCalledTimes(1);
    expect(window.auth.startInteractiveLogin).not.toHaveBeenCalled();
  });

  it("routes standard browsers directly to interactive login", async () => {
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1");
    const continuation = createAuthContinuation({ intent: "login", returnTo: "/member" });

    const started = await authLaunch.startInteractiveAuth(continuation);

    expect(started).toBe(true);
    expect(window.auth.startInteractiveLogin).toHaveBeenCalledTimes(1);
    expect(window.auth.showEmbeddedBrowserAuthDialog).not.toHaveBeenCalled();
  });

  it("從 LINE 轉過來、沒登入：接續登入（#798）", () => {
    const continuation = createAuthContinuation({ intent: "login", returnTo: "/member" });
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1");

    expect(authLaunch.resumeFromBridge(continuation)).toBe(true);
    expect(window.auth.startInteractiveLogin).toHaveBeenCalledTimes(1);
    const [input, options] = window.auth.startInteractiveLogin.mock.calls[0];
    expect(input).toMatchObject({ intent: "login", returnTo: "/member" });
    expect(options).toEqual({ trigger: "bridge" });
  });

  it("已經登入、沒有接續資料、還在內建瀏覽器裡：都不登入", () => {
    const continuation = createAuthContinuation({ intent: "login", returnTo: "/member" });
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1");
    expect(authLaunch.resumeFromBridge(continuation, { signedIn: true })).toBe(false);
    expect(authLaunch.resumeFromBridge(null)).toBe(false);

    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Line/14.12.0");
    expect(authLaunch.resumeFromBridge(continuation)).toBe(false);
    expect(window.auth.startInteractiveLogin).not.toHaveBeenCalled();
    expect(window.auth.showEmbeddedBrowserAuthDialog).not.toHaveBeenCalled();
  });
});
