// #787 iPhone 主畫面 App 的「用 LINE 登入」：LINE 完成登入後會回到手機的預設瀏覽器，主畫面 App 收不到，
// 所以整段登入改在 Safari 做，會友在那邊按「是」之後，這裡把登入領回來。伺服器端見 server/auth/handoff.mjs。
//
// 登入卡只有這裡會啟動、輪詢、停止：standalone-login-hint.mjs 每次畫登入卡都呼叫 renderLineHandoff，
// 不是登入畫面時呼叫 stopLineHandoff。
import { clearPendingLogout } from "./auth/app-ticket.mjs";
import { isLoginButtonHeld } from "./login-button-busy.mjs";

export const HANDOFF_URL = "/api/auth/handoff";
// 按下之後記著進行中的這一組：App 被系統關掉重開時還能繼續。挑戰值不是憑證，密鑰在 HttpOnly cookie。
export const HANDOFF_PENDING_KEY = "nlc_login_handoff";
export const POLL_INTERVAL_MS = 3000;
export const MAX_POLLS = 40;
export const NOT_OPENED_MS = 4000;
// 連按只開一次 Safari（#820）
export const REOPEN_GUARD_MS = 1500;
// 換帳號時留給下一次登入的標記（同 auth.js 的 SIGN_IN_PROMPT_KEY）；在 Safari 登入本來就會顯示登入頁
const SIGN_IN_PROMPT_KEY = "nlc_auth_sign_in_prompt";
const REQUEST_TIMEOUT_MS = 8000;
// 伺服器剩 30 分鐘以上會沿用同一組；登入卡開著很久就再要一次。
const REFRESH_REMAINING_MS = 25 * 60 * 1000;
// 挑戰值到期後，已經在 Safari 登入的人還有時間確認和領取（同伺服器的 CLAIM_GRACE_SEC）。
const PENDING_GRACE_MS = 30 * 60 * 1000;

const DEFAULT_COPY = {
  open: "用 LINE 登入",
  chrome: "改用 Chrome",
  other: "用其他方式登入",
  preparing: "正在準備，請稍等一下。",
  ready: "準備好了，請再按一次「用 LINE 登入」。",
  code: "核對數字：",
  waiting: "請在剛打開的瀏覽器登入。看到同樣的數字就按「是」，再回到這裡，會自動登入。",
  reopen: "重新打開 Safari",
  expired: "剛才的登入已經過期，請再按一次「用 LINE 登入」。",
  inactive: "這個帳號目前無法使用聖經速讀，請聯繫教會同工。",
  notOpened: "如果 Safari 沒有打開，請照下面的說明登入。"
};

let run = 0; // 每次重畫或停止就加一，之前還沒回來的請求作廢
let ready = null; // { challenge, code, expiresAt }
let starting = null;
let pollTimer = null;
let openTimer = null;
let claiming = false;
let claimRequest = null; // 進行中的領取，改用其他方式登入時中斷
let openedAt = 0;
let polls = 0;
let view = null;
let listening = false;

function readPending(storage, now) {
  try {
    const value = JSON.parse(storage.getItem(HANDOFF_PENDING_KEY) || "null");
    if (value?.challenge && value.code && value.expiresAt + PENDING_GRACE_MS > now) return value;
    if (value) storage.removeItem(HANDOFF_PENDING_KEY);
  } catch (_) {
    // 讀不到就當作沒有進行中
  }
  return null;
}

function writePending(storage, value) {
  try {
    if (value) storage.setItem(HANDOFF_PENDING_KEY, JSON.stringify(value));
    else storage.removeItem(HANDOFF_PENDING_KEY);
  } catch (_) {
    // 存不了：這次開著的時候照樣能領，只是重開後不會接續
  }
}

async function post(action, controller = new AbortController()) {
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(HANDOFF_URL, {
      method: "POST",
      headers: { "x-nlc-auth": "1", "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      body: JSON.stringify({ action }),
      signal: controller.signal
    });
    return response.ok ? await response.json() : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 登入卡一出現就先要好：按下去才發請求的話，iPhone 會當成不是使用者按的，不一定打得開 Safari。
const usableReady = () => (ready && ready.expiresAt - Date.now() > REFRESH_REMAINING_MS ? ready : null);

async function ensureReady() {
  if (usableReady()) return ready;
  if (!starting) {
    starting = post("start").then((body) => {
      ready = body?.challenge && body.code && body.expires_in > 0
        ? { challenge: body.challenge, code: body.code, expiresAt: Date.now() + body.expires_in * 1000 }
        : null;
      return ready;
    }).finally(() => { starting = null; });
  }
  return starting;
}

function getCopy() {
  return { ...DEFAULT_COPY, ...globalThis.window?.APP_COPY?.loginLineHandoff };
}

function stopTimers() {
  clearTimeout(pollTimer);
  clearTimeout(openTimer);
  pollTimer = null;
  openTimer = null;
}

/** 不是要會友登入的畫面（離線、沒註冊、已進 App）：收起來，不再領取。 */
export function stopLineHandoff(loginGate) {
  run += 1;
  view = null;
  stopTimers();
  loginGate?.classList?.remove("login-gate--line-handoff");
}

/**
 * 會友改按「用其他方式登入」（#820）：不再等 Safari 那一次。進行中的領取要中斷，
 * 不然晚回來的結果會重新載入頁面，打斷正要前往的登入頁。
 */
export function cancelLineHandoff() {
  if (!view?.pending) return;
  stopTimers();
  claimRequest?.abort();
  run += 1;
  openedAt = 0;
  Object.assign(view, { pending: false, notice: "" });
  writePending(view.storage, null);
  paintIdle();
}

// 一開始只有「用 LINE 登入」一個按鈕，沒有說明；按了之後（waiting）才出現核對數字和下一步。
// handoff 是 null＝登入連結還沒拿到，按鈕先給會友看，按了再處理（onOpen）。
function paint(handoff, { waiting = false, status = "", fallback = false } = {}) {
  const { box, fallbackEl, loginGate, button } = view;
  const copy = getCopy();
  const open = box.querySelector("[data-login-line-open]");
  const chrome = box.querySelector("[data-login-line-chrome]");
  // x-safari-https:// 不是 Apple 正式文件寫的，2026-12-25 在 iPhone 主畫面 App 實測可用。
  const path = handoff && `${location.host}/api/auth/login?handoff=${encodeURIComponent(handoff.challenge)}&app=browser`;
  open.href = path ? `x-safari-https://${path}` : "#";
  open.textContent = waiting ? copy.reopen : copy.open;
  chrome.href = path ? `googlechromes://${path}` : "#";
  chrome.textContent = copy.chrome;
  chrome.classList.toggle("hidden", !waiting);
  for (const [name, text] of [["code", waiting ? `${copy.code}${handoff.code}` : ""], ["text", waiting ? copy.waiting : ""]]) {
    const el = box.querySelector(`[data-login-line-${name}]`);
    el.textContent = text;
    el.classList.toggle("hidden", !text);
  }
  box.querySelector("[data-login-line-status]").textContent = status;
  box.classList.remove("hidden");
  fallbackEl?.classList.toggle("hidden", !fallback);
  loginGate.classList.add("login-gate--line-handoff");
  // 正在前往登入頁時不要蓋掉「正在前往會員中心…」（#820）
  if (button && !isLoginButtonHeld()) button.textContent = copy.other;
}

function onOpen(event) {
  if (!view) return;
  // 已經按了「用其他方式登入」、正在前往登入頁：不要同時又開始 Safari 那一次（#820）
  if (isLoginButtonHeld()) {
    event.preventDefault();
    return;
  }
  const { handoff, storage } = view;
  if (!handoff) {
    // 連結還沒拿到：等拿到才開得了 Safari，而且要會友再按一次（自動開會被 iPhone 擋）
    event.preventDefault();
    view.tapped = true;
    view.failed = false;
    void showReady();
    return;
  }
  if (handoff.expiresAt <= Date.now()) {
    // 登入卡放太久：換一組新的，請會友再按一次
    event.preventDefault();
    void restart(getCopy().expired);
    return;
  }
  if (Date.now() - openedAt < REOPEN_GUARD_MS) {
    event.preventDefault();
    return;
  }
  openedAt = Date.now();
  // 會友自己按登入：上次沒撤銷成功的登出不用再補（同 auth.startInteractiveLogin）
  clearPendingLogout(storage);
  writePending(storage, handoff);
  Object.assign(view, { pending: true, tapped: false, notice: "" });
  polls = 0;
  paint(handoff, { waiting: true });
  schedulePoll();
  clearTimeout(openTimer);
  openTimer = setTimeout(() => {
    if (view && document.visibilityState === "visible") paint(handoff, { waiting: true, status: getCopy().notOpened, fallback: true });
  }, NOT_OPENED_MS);
}

async function restart(notice) {
  if (!view) return;
  writePending(view.storage, null);
  ready = null;
  openedAt = 0;
  Object.assign(view, { pending: false, tapped: false, failed: false, notice });
  stopTimers();
  await showReady();
}

// 還沒開始等 Safari 的畫面。tapped＝連結沒備好就按過了，要告訴會友現在的情況；沒按過就不多話。
function paintIdle() {
  const { handoff, tapped, failed, notice } = view;
  const copy = getCopy();
  if (handoff) return paint(handoff, { status: tapped ? copy.ready : notice });
  // 新登入沒開或連不上：按過的人才看到「複製網址」的說明
  if (tapped && failed) return paint(null, { fallback: true });
  return paint(null, { status: tapped ? copy.preparing : notice });
}

async function showReady() {
  const current = run;
  // 要換新的連結時，舊的先不能按：密鑰 cookie 會跟著換掉，用舊連結登入就領不到了
  view.handoff = usableReady();
  paintIdle();
  if (view.handoff) return;
  const handoff = await ensureReady();
  if (current !== run || !view || view.pending) return;
  view.handoff = handoff;
  view.failed = !handoff;
  paintIdle();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = null;
  if (!view?.pending || document.visibilityState === "hidden" || polls >= MAX_POLLS) return;
  pollTimer = setTimeout(() => { void claim(); }, POLL_INTERVAL_MS);
}

async function claim() {
  if (claiming || !view?.pending || view.loginGate.classList.contains("hidden")) return;
  const current = run;
  const { storage } = view;
  claiming = true;
  polls += 1;
  claimRequest = new AbortController();
  const { signal } = claimRequest;
  const answer = await post("claim", claimRequest);
  const body = signal.aborted ? null : answer;
  claimRequest = null;
  claiming = false;
  // 登入 cookie 已經換好：登入卡還開著（中途重畫過也算）就重新載入進 App
  if (body?.state === "signed_in" || body?.state === "already_signed_in") {
    writePending(storage, null);
    // 只有這次真的領到才清；already_signed_in 可能是還沒登出成功的舊帳號
    if (body.state === "signed_in") {
      try { storage.removeItem(SIGN_IN_PROMPT_KEY); } catch (_) { /* 下次登入多顯示一次登入頁而已 */ }
    }
    stopTimers();
    if (view && !view.loginGate.classList.contains("hidden")) view.reload();
    return;
  }
  if (current !== run || !view?.pending) {
    schedulePoll();
    return;
  }
  if (body?.state === "expired") return void restart(getCopy().expired);
  if (body?.state === "inactive") return void restart(getCopy().inactive);
  schedulePoll();
}

function onVisible() {
  if (document.visibilityState === "hidden") {
    // 真的離開了：Safari 有打開；回來時再領
    stopTimers();
    return;
  }
  if (!view) return;
  polls = 0;
  if (view.pending) void claim();
  else void showReady();
}

/**
 * 畫登入卡上的「用 LINE 登入」。登入卡會重畫很多次，重複呼叫不會重複發請求。
 * @param {HTMLElement} loginGate
 */
export function renderLineHandoff(loginGate, { storage = globalThis.localStorage, reload = () => location.reload() } = {}) {
  const box = loginGate?.querySelector?.("[data-login-line-handoff]");
  if (!box) return;
  run += 1;
  stopTimers();
  // 同一張卡重畫：按過沒有、要說的那句話都要留著
  const { tapped = false, failed = false, notice = "" } = view?.loginGate === loginGate ? view : {};
  view = {
    loginGate, box, storage, reload, tapped, failed, notice,
    fallbackEl: loginGate.querySelector("[data-login-standalone-fallback]"),
    button: loginGate.querySelector("#btn-gate-nlc-login"),
    handoff: null,
    pending: false
  };
  if (!box.dataset.bound) {
    box.dataset.bound = "1";
    box.querySelector("[data-login-line-open]").addEventListener("click", onOpen);
    box.querySelector("[data-login-line-chrome]").addEventListener("click", onOpen);
  }
  if (!listening) {
    listening = true;
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", (event) => { if (event.persisted) onVisible(); });
  }
  const pending = readPending(storage, Date.now());
  if (pending) {
    view.handoff = pending;
    view.pending = true;
    polls = 0;
    paint(pending, { waiting: true });
    // 呼叫端這時可能還沒把登入卡打開，等它畫完再領
    queueMicrotask(() => { void claim(); });
    return;
  }
  void showReady();
}
