// @vitest-environment jsdom
// 後台唯讀名單（#742）：系統管理員在「人 → 唯讀名單」加入、移除（請求預算、再確認、就地更新）；
// 沒有 viewers.manage 看不到這個分頁；名單上的人頁首標「唯讀」、導覽只有看的區。
import { afterEach, describe, it, expect, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AdminApp } from "../src/App.tsx";
import { createAdminApi, describeAdminError, AdminApiError, type AdminApi } from "../src/api.ts";
import type { AdminAuth } from "../src/auth.ts";
import { parseRoute, formatRoute } from "../src/route.ts";
import { visibleAreaTabs } from "../src/tabs.ts";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const V1 = "31111111-2222-4333-8444-555555555551";
const U2 = "31111111-2222-4333-8444-555555555552";
const ADMIN_HIT = "31111111-2222-4333-8444-555555555553";

const ADMIN_CAPS = ["console.access", "support.read", "support.pii", "accounts.read", "accounts.write", "export", "viewers.manage"];
const VIEWER_CAPS = ["console.access", "plans.read", "stats.read", "accounts.read", "support.read", "support.pii"];

const viewer = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  profile_id: id, name, email_masked: "v***@example.com", great_region: "北區", pastoral_zone: "一牧區", small_group: "喜樂小組",
  role_code: "member", role_label: null, is_active: true, added_at: "2026-12-01T02:00:00Z", added_by_name: "王管理", ...extra
});

type Call = { action: string; params: any };
type Out = { status?: number; data?: unknown; error?: string };

function makeRespond(capabilities: string[], overrides: Partial<Record<string, (params: any) => Out>> = {}, readOnly = false) {
  let list = [viewer(V1, "<b>陳觀察</b>")];
  return (action: string, params: any): Out => {
    const override = overrides[action];
    if (override) return override(params);
    switch (action) {
      case "bootstrap":
        return { data: {
          me: { id: "me-1", name: "王管理", email: null, role_code: readOnly ? "member" : "admin", role_label: readOnly ? null : "系統管理員" },
          feature_settings: [], org: [], capabilities, read_only: readOnly
        } };
      case "viewer_list":
        return { data: list };
      case "user_search":
        return { data: [
          { id: V1, name: "陳觀察", email_masked: null, great_region: "北區", pastoral_zone: "一牧區", small_group: null, is_active: true, role_code: "member" },
          { id: ADMIN_HIT, name: "陳管理", email_masked: null, great_region: null, pastoral_zone: null, small_group: null, is_active: true, role_code: "admin" },
          { id: U2, name: "陳新人", email_masked: "n***@example.com", great_region: "南區", pastoral_zone: "三牧區", small_group: null, is_active: true, role_code: "member" }
        ] };
      case "viewer_set":
        list = params.enabled
          ? [...list, viewer(params.profile_id, "陳新人", { great_region: "南區", pastoral_zone: "三牧區", small_group: null })]
          : list.filter((item) => item.profile_id !== params.profile_id);
        return { data: { changed: true, viewers: list } };
      case "directory_list":
        return { data: { items: [], total: 0, next_cursor: null, all_count: 0 } };
      default:
        return { data: null };
    }
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  window.location.hash = "";
  vi.restoreAllMocks();
});

async function flush(ms = 0) {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

function makeApi(respond: ReturnType<typeof makeRespond>, requests: Call[]): AdminApi {
  const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
    const { action, params } = JSON.parse(String(init.body));
    requests.push({ action, params });
    const out = respond(action, params);
    if (out.error) return new Response(JSON.stringify({ error: out.error, request_id: "srv" }), { status: out.status || 500 });
    return new Response(JSON.stringify({ data: out.data, request_id: "srv" }), { status: 200 });
  });
  return createAdminApi({ url: "https://api.test/admin-api", getToken: () => "token-in-memory", fetchImpl });
}

async function mount(initialHash: string, respond: ReturnType<typeof makeRespond>) {
  window.location.hash = initialHash;
  const requests: Call[] = [];
  const api = makeApi(respond, requests);
  const auth: AdminAuth = {
    init: vi.fn(async () => ({ status: "signed_in" as const })),
    login: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    getToken: () => "token-in-memory",
    getIdToken: () => null
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AdminApp auth={auth} api={api} environment="staging" win={window} />); });
  await flush();
  return { requests, el: container };
}

const actions = (requests: Call[]) => requests.map((r) => r.action);
const button = (el: Element, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.includes(label)) as HTMLButtonElement;
const confirmBox = (el: Element) => el.querySelector("[role=alertdialog]")!;

async function click(target: HTMLElement | null) {
  await act(async () => { target!.click(); });
  await flush();
}

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("唯讀名單（系統管理員）", () => {
  it("opens with one viewer_list and lists who is on it, names as text", async () => {
    const { requests, el } = await mount("#/people/viewers", makeRespond(ADMIN_CAPS));
    expect(actions(requests)).toEqual(["bootstrap", "viewer_list"]);
    expect([...el.querySelectorAll(".adm-support-tabs a")].map((a) => a.textContent)).toEqual(["名單與查詢", "管理範圍", "唯讀名單"]);
    const rows = el.querySelectorAll(".adm-viewers__row");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("<b>陳觀察</b>");
    expect(rows[0].querySelector("b")).toBeNull();
    expect(rows[0].textContent).toContain("北區・一牧區・喜樂小組・v***@example.com");
    expect(rows[0].textContent).toContain("王管理");
    expect(rows[0].querySelector("a")!.getAttribute("href")).toBe(`#/people/user/${V1}?${new URLSearchParams({ reason: "從唯讀名單查看" })}`);
  });

  it("adds someone: search, admins and people already listed can't be picked, confirm with a reason, list updates in place", async () => {
    const { requests, el } = await mount("#/people/viewers", makeRespond(ADMIN_CAPS));
    await click(button(el, "加入"));
    await setInput(el.querySelector<HTMLInputElement>(".adm-team-add input")!, "陳");
    await click(button(el.querySelector(".adm-team-add")!, "搜尋"));
    expect(requests.find((r) => r.action === "user_search")!.params).toEqual({ q: "陳" });
    const hits = [...el.querySelectorAll(".adm-team-add__hit")];
    expect(hits[0].textContent).toContain("已在名單上");
    expect(hits[0].querySelector("button")!.disabled).toBe(true);
    expect(hits[1].textContent).toContain("系統管理員");
    expect(hits[1].querySelector("button")!.disabled).toBe(true);
    await click(hits[2].querySelector("button"));
    expect(confirmBox(el).textContent).toContain("要把「陳新人」（南區・三牧區）加入唯讀名單嗎");
    await setInput(confirmBox(el).querySelector("input")!, " 協助看報表 ");
    await click(button(confirmBox(el), "加入"));
    expect(requests.filter((r) => r.action === "viewer_set").map((r) => r.params)).toEqual([{ profile_id: U2, enabled: true, reason: "協助看報表" }]);
    expect(el.querySelectorAll(".adm-viewers__row")).toHaveLength(2);
    expect(el.querySelector("[role=status]")!.textContent).toBe("已把「陳新人」加入唯讀名單。");
    // 就地更新：不重抓名單
    expect(actions(requests).filter((action) => action === "viewer_list")).toHaveLength(1);
  });

  it("removes someone after confirming; cancel sends nothing", async () => {
    const { requests, el } = await mount("#/people/viewers", makeRespond(ADMIN_CAPS));
    await click(button(el, "移出"));
    await click(button(confirmBox(el), "取消"));
    expect(actions(requests)).not.toContain("viewer_set");
    await click(button(el, "移出"));
    expect(confirmBox(el).textContent).toContain("移出後他下一次操作就進不了後台");
    await click(button(confirmBox(el), "移出"));
    expect(requests.filter((r) => r.action === "viewer_set").map((r) => r.params)).toEqual([{ profile_id: V1, enabled: false, reason: null }]);
    expect(el.querySelectorAll(".adm-viewers__row")).toHaveLength(0);
    expect(el.textContent).toContain("目前沒有人在唯讀名單上");
  });

  it("shows server refusals in plain words and keeps the list", async () => {
    const { el } = await mount("#/people/viewers", makeRespond(ADMIN_CAPS, { viewer_set: () => ({ status: 400, error: "account_inactive" }) }));
    await click(button(el, "移出"));
    await click(button(confirmBox(el), "移出"));
    expect(el.textContent).toContain("這個帳號已停用，不能加入唯讀名單。");
    expect(el.querySelectorAll(".adm-viewers__row")).toHaveLength(1);
    expect(describeAdminError(new AdminApiError(400, "already_admin", "r"))).toContain("系統管理員本來就看得到全部");
  });
});

describe("沒有 viewers.manage", () => {
  it("has no 唯讀名單 tab and the URL shows no access without asking the server", async () => {
    const caps = ADMIN_CAPS.filter((cap) => cap !== "viewers.manage");
    expect(visibleAreaTabs("people", caps).map((tab) => tab.id)).toEqual(["directory", "scopes"]);
    const { requests, el } = await mount("#/people/viewers", makeRespond(caps));
    expect(actions(requests)).toEqual(["bootstrap"]);
    expect(el.textContent).toContain("只有系統管理員能管理後台唯讀名單。");
  });

  it("a listed person sees 唯讀 in the top bar and only the areas for looking", async () => {
    const { el } = await mount("#/people", makeRespond(VIEWER_CAPS, {}, true));
    expect(el.querySelector(".adm-topbar, header")!.textContent).toContain("唯讀");
    const nav = [...el.querySelectorAll(".adm-nav__link")].map((a) => a.textContent);
    expect(nav).toEqual(["首頁", "計畫", "測驗", "報表", "人", "回報收件匣"]);
    expect([...el.querySelectorAll(".adm-support-tabs a")].map((a) => a.textContent)).toEqual(["名單與查詢", "管理範圍"]);
  });
});

describe("網址", () => {
  it("#/people/viewers round-trips", () => {
    expect(parseRoute("#/people/viewers")).toEqual({ view: "people", tab: "viewers", profileId: null });
    expect(formatRoute({ view: "people", tab: "viewers", profileId: null })).toBe("#/people/viewers");
    expect(parseRoute("#/people/viewers/x")).toEqual({ view: "not_found" });
  });
});
