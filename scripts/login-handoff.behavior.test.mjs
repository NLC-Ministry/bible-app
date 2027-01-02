// @vitest-environment jsdom
// #787：用 index.html 真正的登入卡跑「用 LINE 登入」，和瀏覽器裡的確認頁。假的只有網路和重新載入。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HOST = "bible-staging.example.test";
const T0 = Date.parse("2026-12-25T08:00:00Z");
const gateHtml = new DOMParser().parseFromString(readFileSync("index.html", "utf8"), "text/html").querySelector("#login-gate").outerHTML;

let api;
let calls;
let reload;
let visibility;
let gateModule;
let handoff;
let issued;

const flush = () => vi.advanceTimersByTimeAsync(0);
const gate = () => document.getElementById("login-gate");
const q = (name) => gate().querySelector(`[${name}]`);
const mainButton = () => document.getElementById("btn-gate-nlc-login");
const hidden = (el) => Boolean(el.closest(".hidden"));
const actions = () => calls.map((call) => call.action);
const pending = () => JSON.parse(localStorage.getItem("nlc_login_handoff"));

function applyView(options = {}) {
  return gateModule.applyLoginGateView({ hasTokens: false, loginGate: gate(), buttonEl: mainButton(), ...options });
}

function setVisibility(value) {
  visibility = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

function tapLine() {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  q("data-login-line-open").dispatchEvent(event);
  return event;
}

// 重新載入頁面：模組和 DOM 重來，localStorage 留著
async function openCard() {
  handoff?.stopLineHandoff();
  vi.resetModules();
  document.body.innerHTML = `${gateHtml}<div class="app-layout hidden"></div>`;
  handoff = await import("../js/login-handoff.mjs");
  gateModule = await import("../js/login-onboarding-gate.mjs");
  applyView();
  await flush();
}

beforeEach(async () => {
  vi.useFakeTimers({ now: T0 });
  localStorage.clear();
  calls = [];
  issued = 0;
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.stubGlobal("navigator", { standalone: true, onLine: true });
  reload = vi.fn();
  vi.stubGlobal("location", { host: HOST, origin: `https://${HOST}`, search: "", reload });
  api = {
    start: () => ({ challenge: `c${++issued}`, code: `4${issued}`, expires_in: 3600 }),
    claim: () => ({ state: "waiting" })
  };
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    if (url !== "/api/auth/handoff") return new Response("{}", { status: 404 });
    const body = JSON.parse(init.body);
    calls.push({ ...body, headers: init.headers });
    const result = api[body.action]();
    return result ? new Response(JSON.stringify(result)) : new Response("{}", { status: 503 });
  }));
  await openCard();
});

afterEach(() => {
  handoff.stopLineHandoff(gate());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("主畫面 App 的登入卡", () => {
  it("一開始只有兩個按鈕、沒有說明，連結已經備好", () => {
    const path = `${HOST}/api/auth/login?handoff=c1&app=browser`;
    expect(q("data-login-line-open").getAttribute("href")).toBe(`x-safari-https://${path}`);
    expect(mainButton().textContent).toBe("用其他方式登入");
    const visible = gate().cloneNode(true);
    visible.querySelectorAll(".hidden").forEach((el) => el.remove());
    expect(visible.textContent.replace(/\s+/g, "")).toBe("新生命聖經速讀計畫用LINE登入用其他方式登入");
    expect(hidden(q("data-login-line-handoff"))).toBe(false);
    expect(hidden(q("data-login-standalone-copy"))).toBe(true);
    expect(calls[0].headers["x-nlc-auth"]).toBe("1");
  });

  it("按了用 LINE 登入，才出現核對數字、下一步和 Chrome", () => {
    tapLine();
    expect(q("data-login-line-code").textContent).toBe("核對數字：41");
    expect(q("data-login-line-text").textContent).toContain("按「是」");
    expect(q("data-login-line-chrome").getAttribute("href")).toBe(`googlechromes://${HOST}/api/auth/login?handoff=c1&app=browser`);
    for (const name of ["code", "text", "chrome"]) expect(hidden(q(`data-login-line-${name}`))).toBe(false);
    // Chrome 要看得出來是按鈕，不是一行文字連結
    expect(q("data-login-line-chrome").textContent).toBe("改用 Chrome");
    expect(q("data-login-line-chrome").classList.contains("secondary-btn")).toBe(true);
  });

  it("連結還沒拿到就按：請會友稍等，拿到後再按一次就能開", async () => {
    let release;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await openCard();
    expect(hidden(q("data-login-line-open"))).toBe(false);
    expect(tapLine().defaultPrevented).toBe(true);
    expect(q("data-login-line-status").textContent).toContain("正在準備");
    release(new Response(JSON.stringify(api.start())));
    await flush();
    expect(q("data-login-line-status").textContent).toContain("請再按一次");
    expect(tapLine().defaultPrevented).toBe(false);
  });

  it("連結沒備好就按、切走再回來才連不上：仍顯示複製網址的說明，重畫也不會收掉", async () => {
    let release;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await openCard();
    tapLine();
    setVisibility("hidden");
    setVisibility("visible");
    expect(q("data-login-line-status").textContent).toContain("正在準備");
    release(new Response("{}", { status: 503 }));
    await flush();
    expect(hidden(q("data-login-standalone-copy"))).toBe(false);
    api.start = () => null;
    applyView();
    await flush();
    expect(hidden(q("data-login-standalone-copy"))).toBe(false);
  });

  it("登入卡放久了、回前景換新連結：換好之前舊連結按不下去", async () => {
    await vi.advanceTimersByTimeAsync(36 * 60_000);
    let release;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    setVisibility("visible");
    expect(q("data-login-line-open").getAttribute("href")).toBe("#");
    expect(tapLine().defaultPrevented).toBe(true);
    expect(pending()).toBeNull();
    release(new Response(JSON.stringify(api.start())));
    await flush();
    expect(q("data-login-line-open").getAttribute("href")).toContain("handoff=c2");
    expect(tapLine().defaultPrevented).toBe(false);
  });

  it("重畫登入卡不會重複要連結", async () => {
    applyView();
    applyView();
    await flush();
    expect(actions()).toEqual(["start"]);
    expect(mainButton().textContent).toBe("用其他方式登入");
  });

  it("不是 iPhone 主畫面 App：完全不發請求，按鈕照舊", async () => {
    calls = [];
    vi.stubGlobal("navigator", { onLine: true });
    await openCard();
    expect(calls).toEqual([]);
    expect(mainButton().textContent).toBe("登入");
    expect(hidden(q("data-login-line-handoff"))).toBe(true);
  });

  it("新登入沒開或連不上：按了才顯示複製網址的說明", async () => {
    api.start = () => null;
    await openCard();
    expect(hidden(q("data-login-standalone-copy"))).toBe(true);
    expect(tapLine().defaultPrevented).toBe(true);
    await flush();
    expect(hidden(q("data-login-standalone-copy"))).toBe(false);
    expect(mainButton().textContent).toBe("用其他方式登入");
  });

  it("連結還沒回來就換成別的畫面：不會蓋掉那個畫面的按鈕", async () => {
    vi.resetModules();
    document.body.innerHTML = gateHtml;
    handoff = await import("../js/login-handoff.mjs");
    gateModule = await import("../js/login-onboarding-gate.mjs");
    applyView();
    applyView({ hasTokens: true, block: { reason: "member_not_registered" } });
    await flush();
    expect(mainButton().textContent).toBe("去註冊");
    expect(gate().classList.contains("login-gate--line-handoff")).toBe(false);
  });

  it("按了之後離開再回來：領到就重新載入", async () => {
    expect(tapLine().defaultPrevented).toBe(false);
    expect(pending().challenge).toBe("c1");
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(actions()).toEqual(["start"]);

    setVisibility("visible");
    await flush();
    expect(actions()).toEqual(["start", "claim"]);
    expect(reload).not.toHaveBeenCalled();

    api.claim = () => ({ state: "signed_in" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(pending()).toBeNull();
  });

  it("App 被系統關掉重開：接著領，不換一組", async () => {
    tapLine();
    calls = [];
    api.claim = () => ({ state: "signed_in" });
    await openCard();
    expect(actions()).toEqual(["claim"]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("領取途中登入卡重畫，結果照樣生效", async () => {
    tapLine();
    let release;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    setVisibility("visible");
    applyView();
    release(new Response(JSON.stringify({ state: "signed_in" })));
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("過期：換一組新的並請會友再按一次", async () => {
    tapLine();
    api.claim = () => ({ state: "expired" });
    setVisibility("visible");
    await flush();
    expect(pending()).toBeNull();
    expect(q("data-login-line-status").textContent).toContain("過期");
    expect(q("data-login-line-open").getAttribute("href")).toContain("handoff=c2");
  });

  it("過期後新連結還沒回來：舊連結按不下去", async () => {
    tapLine();
    api.claim = () => ({ state: "expired" });
    let release;
    setVisibility("visible");
    fetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await flush();
    expect(q("data-login-line-open").getAttribute("href")).toBe("#");
    expect(tapLine().defaultPrevented).toBe(true);
    release(new Response(JSON.stringify(api.start())));
    await flush();
    expect(tapLine().defaultPrevented).toBe(false);
  });

  it("登入卡開著超過一小時才按：不送出過期的連結", async () => {
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(tapLine().defaultPrevented).toBe(true);
    await flush();
    expect(q("data-login-line-open").getAttribute("href")).toContain("handoff=c2");
    expect(pending()).toBeNull();
  });

  it("按了 4 秒還在原畫面：露出備用說明；有離開過就不顯示", async () => {
    tapLine();
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(5000);
    setVisibility("visible");
    await flush();
    expect(hidden(q("data-login-standalone-copy"))).toBe(true);
    tapLine();
    await vi.advanceTimersByTimeAsync(4000);
    expect(hidden(q("data-login-standalone-copy"))).toBe(false);
    expect(q("data-login-line-status").textContent).toContain("Safari 沒有打開");
  });

  it("連按只開一次 Safari；隔一下還可以重新打開（#820）", async () => {
    expect(tapLine().defaultPrevented).toBe(false);
    expect(tapLine().defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(handoff.REOPEN_GUARD_MS);
    expect(tapLine().defaultPrevented).toBe(false);
  });

  it("改用其他方式登入：不再等 Safari，進行中的領取晚回來也不會重新載入（#820）", async () => {
    tapLine();
    let signal;
    let release;
    fetch.mockImplementationOnce((_url, init) => new Promise((resolve) => { signal = init.signal; release = resolve; }));
    setVisibility("visible");
    expect(signal.aborted).toBe(false);
    calls = [];
    handoff.cancelLineHandoff();
    expect(signal.aborted).toBe(true);
    release(new Response(JSON.stringify({ state: "signed_in" })));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(actions()).toEqual([]);
    expect(reload).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
    // 在登入頁按返回：回到一開始的兩個按鈕，馬上可以再按
    expect(hidden(q("data-login-line-code"))).toBe(true);
    expect(tapLine().defaultPrevented).toBe(false);
  });

  it.each([["signed_in", null], ["already_signed_in", "login"]])(
    "換帳號留下的標記：這次領到才清，原本就登入著的不清（#820）：%s", async (state, left) => {
    localStorage.setItem("nlc_auth_sign_in_prompt", "login");
    tapLine();
    api.claim = () => ({ state });
    setVisibility("visible");
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("nlc_auth_sign_in_prompt")).toBe(left);
  });

  it("一直沒按「是」：輪詢有上限；連不上不會把流程丟掉", async () => {
    tapLine();
    api.claim = () => null;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(actions().filter((action) => action === "claim")).toHaveLength(handoff.MAX_POLLS);
    expect(pending().challenge).toBe("c1");
  });
});

describe("瀏覽器裡的確認頁", () => {
  const PENDING = { state: "pending", login_id: "id-1", code: "47", name: "<b>王小明</b>", account: "0912-***-678" };
  let card;
  let replies;
  let posted;

  async function openPage(search, ...queue) {
    replies = queue;
    posted = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (init.body) posted.push(JSON.parse(init.body));
      const reply = replies.shift();
      return reply ? new Response(JSON.stringify(reply)) : new Response("{}", { status: 503 });
    }));
    document.body.innerHTML = `<div id="card"></div>`;
    card = document.getElementById("card");
    const { startHandoffPage } = await import("../js/login-handoff-page.mjs");
    await startHandoffPage(card, { search });
  }

  it("顯示帳號、數字和防詐騙提醒；按「是」核准畫面上那一次登入", async () => {
    await openPage("?h=chal", PENDING, { state: "approved" });
    expect(card.textContent).toContain("<b>王小明</b>");
    expect(card.querySelector("b")).toBeNull();
    expect(card.textContent).toContain("47");
    expect(card.textContent).toContain("別人傳給你");
    expect(card.querySelector("a").getAttribute("href")).toBe("/api/auth/login?handoff=chal&app=browser");
    card.querySelector("button").click();
    await flush();
    expect(fetch.mock.calls[0][0]).toBe("/api/auth/handoff?h=chal");
    expect(posted).toEqual([{ action: "approve", login_id: "id-1" }]);
    expect(card.textContent).toContain("回到主畫面的 App");
    expect(card.querySelector("button")).toBeNull();
  });

  it.each([
    ["?error=logto_access_denied&h=chal", "/api/auth/login?handoff=chal&app=browser"],
    ["?error=sso_unavailable&h=chal", "/api/auth/login?handoff=chal&app=browser"],
    ["?error=handoff_expired", undefined],
    ["?error=handoff_used&h=chal", undefined],
    ["?error=account_inactive&h=chal", undefined]
  ])("失敗 %s：能重試的才給重試連結", async (search, href) => {
    await openPage(search);
    expect(card.textContent).toContain("沒有登入成功");
    expect(card.querySelector("a")?.getAttribute("href")).toBe(href);
  });

  it("過期或沒有這次登入：請會友回 App 重新開始；連不上：重新整理", async () => {
    await openPage("?h=chal", { state: "expired" });
    expect(card.textContent).toContain("再按一次「用 LINE 登入」");
    await openPage("?h=chal");
    expect(card.querySelector("button").textContent).toBe("重新整理");
  });
});
