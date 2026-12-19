// @vitest-environment jsdom
// #778：開機畫面第一次繪製就看得到，主畫面或登入卡任一顯示就藏起來（純 CSS，不靠腳本）。
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

const html = readFileSync("index.html", "utf8");
const app = readFileSync("js/app.js", "utf8");

function loadShell() {
  const doc = new DOMParser().parseFromString(html, "text/html");
  // 只留開機畫面需要的部分：內嵌樣式、主畫面、登入卡、開機畫面（外部 CSS／腳本不載）。
  document.head.innerHTML = "";
  document.head.appendChild(doc.getElementById("boot-splash-style"));
  document.body.innerHTML = "";
  for (const el of [doc.querySelector(".app-layout"), doc.getElementById("login-gate"), doc.getElementById("boot-splash")]) {
    const clone = el.cloneNode(false);
    if (el.id === "boot-splash") clone.innerHTML = el.innerHTML;
    document.body.appendChild(clone);
  }
}

const splashDisplay = () => getComputedStyle(document.getElementById("boot-splash")).display;

describe("boot splash (#778)", () => {
  beforeEach(loadShell);

  it("is visible while both the app shell and the login gate are hidden", () => {
    expect(splashDisplay()).toBe("flex");
  });

  it("hides as soon as the app shell is shown", () => {
    document.querySelector(".app-layout").classList.remove("hidden");
    expect(splashDisplay()).toBe("none");
  });

  it("hides as soon as the login gate is shown", () => {
    document.getElementById("login-gate").classList.remove("hidden");
    expect(splashDisplay()).toBe("none");
  });

  it("has no sign-in button, so a signed-in member never sees a login prompt flash", () => {
    const splash = document.getElementById("boot-splash");
    expect(splash.querySelector("button, a, input")).toBeNull();
    expect(splash.textContent).toContain("正在確認登入");
  });

  it("sits after both siblings in the body (the CSS sibling selector depends on it) and adds no inline script", () => {
    const shell = html.indexOf('<div class="app-layout hidden">');
    const gate = html.indexOf('<div class="login-gate hidden" id="login-gate">');
    const splash = html.indexOf('<div id="boot-splash"');
    expect(shell).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(shell);
    expect(splash).toBeGreaterThan(gate);
    // 內嵌 <script> 要更新 CSP 雜湊；開機畫面只用 <style>（style-src 允許 inline）。
    expect(html.slice(splash, html.indexOf("</div>", html.indexOf("正在確認登入")))).not.toContain("<script");
  });

  it("is not counted as ready by the boot watchdog", () => {
    const watchdog = html.slice(html.indexOf('<script id="boot-watchdog">'), html.indexOf("</script>", html.indexOf('<script id="boot-watchdog">')));
    expect(watchdog).toContain('isShown(document.querySelector(".app-layout")) || isShown(document.getElementById("login-gate"))');
    expect(watchdog).not.toContain("boot-splash");
  });
});

describe("boot does not render the home tab behind the login gate (#778)", () => {
  it("defers the post-load tab until the app shell is shown", () => {
    expect(app).toContain("if (isAppShellVisible(document)) await appRouter.switchTab(postLoadTab);");
    expect(app).toContain("else renderTabWhenShellShown(postLoadTab);");
    const helper = app.slice(app.indexOf("function renderTabWhenShellShown("), app.indexOf("function schedulePlanPrewarm("));
    expect(helper).toContain('window.addEventListener("app:shell-shown"');
    expect(helper).toContain("{ once: true }");
    // 開機時用未登入狀態載的資料不能直接拿來畫，收起登入卡後要重新載入。
    expect(helper).toContain("await db.loadUserData(true)");
    // appRouter.currentTab 一開始就是 "dashboard-view"（state.js），只能用導覽號碼判斷有沒有畫過。
    expect(helper).toContain("if (navRenderGuard.current !== navGen) return;");
    expect(helper).not.toContain("appRouter.currentTab");
  });

  it("only marks first-tab-rendered when a tab actually rendered", () => {
    expect(app).toContain('if (!bootTabDeferred) window.__bootMark?.("first-tab-rendered");');
  });
});
