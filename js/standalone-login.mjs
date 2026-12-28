// 獨立頁（考試頁 exam.html、批改頁 grade.html）的登入（#789）。
// 這兩頁沒有 app.js 也沒有登入卡，db.init() 不會替它們處理登入，由這裡接手：
// - 沒登入：自動去登入一次，登入完回到同一份考卷；回來還是沒登入就留下按鈕，不一直跳。
// - LINE／FB 內建瀏覽器：先轉到系統瀏覽器（authLaunch）；轉不出去就請會友自己開。
// - 連不上：不叫會友登入，給「再試一次」。
import { detectAuthenticationEnvironment, shouldGateInteractiveAuth } from "./auth-environment.js";
import { isNewLoginOffCached } from "./auth/boot-session.mjs";
import { takeBridgeParams } from "./auth/bridge-params.mjs";
import { hasLoginReturned } from "./auth/login-return.mjs";
import { hasPendingLogout } from "./auth/app-ticket.mjs";

export const AUTO_LOGIN_KEY = "nlc_standalone_auto_login_at";
export const AUTO_LOGIN_COOLDOWN_MS = 5 * 60 * 1000;

const DEFAULT_COPY = {
  redirecting: { text: "正在前往登入頁。沒有自動打開的話，請按「登入」。", button: "登入" },
  signedOut: { text: "還沒有登入。登入後會回到這一頁。", button: "登入" },
  expired: { text: "登入過期了，請再登入一次。登入後會回到這一頁。", button: "重新登入" },
  unreachable: { text: "暫時連不上，請確認網路後再試一次。", button: "再試一次", loginInstead: "還是不行，直接登入" },
  offline: { text: "暫時連不上，請確認網路後再試一次。", button: "再試一次" },
  embedded: { text: "在這個 App 裡沒辦法登入。請複製下面的網址，貼到 Safari 或 Chrome 打開。", button: "複製網址" },
  copied: "已複製，請貼到 Safari 或 Chrome",
  copyFailed: "沒複製成功，請長按上面的網址自己複製。"
};

function getCopy() {
  return { ...DEFAULT_COPY, ...globalThis.window?.APP_COPY?.standaloneLogin };
}

function isEmbeddedBrowser() {
  return shouldGateInteractiveAuth(detectAuthenticationEnvironment(), { authEnvironmentAcknowledged: false });
}

/** 去登入，完成後回到目前這一頁。auto：程式自動轉的（登入診斷要跟會友自己按的分開，#798）。 */
export function launchStandaloneLogin({ auto = false } = {}) {
  const input = { intent: "login", returnTo: window.location.pathname + window.location.search, trigger: auto ? "standalone_auto" : "standalone_button" };
  if (typeof window.authLaunch?.startInteractiveAuth === "function") return window.authLaunch.startInteractiveAuth(input);
  if (typeof window.auth?.startInteractiveLogin === "function") return window.auth.startInteractiveLogin(input, { trigger: input.trigger });
  window.location.replace("/");
  return false;
}

/** 這個分頁 5 分鐘內還沒自動登入過才可以自動；記不下來就不自動（沒辦法防循環）。 */
function claimAutoLogin(now = Date.now()) {
  try {
    const last = Number(sessionStorage.getItem(AUTO_LOGIN_KEY)) || 0;
    if (last <= now && now - last < AUTO_LOGIN_COOLDOWN_MS) return false;
    sessionStorage.setItem(AUTO_LOGIN_KEY, String(now));
    return true;
  } catch (_) {
    return false;
  }
}

function addButton(card, { label, className, attribute, onClick }) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.setAttribute(attribute, "");
  button.textContent = label;
  button.addEventListener("click", onClick);
  card.append(button);
  return button;
}

/** 在 host 裡畫一張說明＋按鈕。kind：redirecting／signedOut／expired／unreachable／offline／embedded。 */
export function renderStandaloneLoginCard(host, kind) {
  if (!host) return null;
  const copy = getCopy();
  const { text, button, loginInstead } = copy[kind];
  const card = document.createElement("div");
  card.className = "standalone-login";
  card.dataset.standaloneLogin = kind;
  const message = document.createElement("p");
  message.setAttribute("role", "status");
  message.textContent = text;
  card.append(message);

  if (kind === "embedded") {
    const url = document.createElement("p");
    url.className = "standalone-login__url";
    url.textContent = window.location.href;
    card.append(url);
    addButton(card, {
      label: button, className: "primary-btn", attribute: "data-standalone-login-copy",
      onClick: async () => {
        try {
          await navigator.clipboard.writeText(window.location.href);
          message.textContent = copy.copied;
        } catch (_) {
          message.textContent = copy.copyFailed;
        }
      }
    });
  } else {
    const reload = kind === "unreachable" || kind === "offline";
    addButton(card, {
      label: button, className: "primary-btn", attribute: "data-standalone-login-button",
      onClick: () => (reload ? window.location.reload() : launchStandaloneLogin())
    });
    if (loginInstead) {
      addButton(card, {
        label: loginInstead, className: "secondary-btn", attribute: "data-standalone-login-anyway",
        onClick: () => launchStandaloneLogin()
      });
    }
  }
  host.replaceChildren(card);
  return card;
}

/**
 * 讀寫考卷只需要登入票。nlc-session 同步失敗（會員中心慢或故障）時 state.supabase 還是
 * 沒登入的 client，用它讀考卷每次都失敗，「重試」也沒用；已登入就直接換成帶登入票的。
 */
export function useSignedInDataClient() {
  try {
    if (!window.auth?.isLoggedIn?.() || typeof window.db?.useNlcDataClient !== "function") return;
    window.db.useNlcDataClient(globalThis.state?.currentProfileId || null);
  } catch (err) {
    console.warn("[standalone-login] data client not ready", err);
  }
}

/**
 * 建立／還原登入。回傳 true＝已登入，可以載入考卷；false＝正在去登入，或畫面上已經有說明和按鈕。
 */
export async function ensureStandaloneLogin({ boot } = {}) {
  try {
    return await resolveStandaloneLogin(boot);
  } catch (err) {
    // 例如瀏覽器封鎖了儲存空間：至少留下按鈕，不要停在「載入中」。
    console.warn("[standalone-login] sign-in check failed", err);
    renderStandaloneLoginCard(boot, "unreachable");
    return false;
  }
}

async function resolveStandaloneLogin(boot) {
  // 先拿掉「接續登入」的參數，否則 db.init() 會接續一次、這裡又登入一次。
  const { bridged } = takeBridgeParams();
  const justSignedIn = hasLoginReturned();
  try {
    await window.db.init({ bridged });
  } catch (err) {
    console.warn("[standalone-login] db.init failed", err);
  }
  // 舊版登入升級成新登入：已經整頁導去登入，不要再載入考卷。
  if (window.db?.authNavigationStarted) return false;
  // 剛登入回來、伺服器還問不到：不知道是誰登入的，不能用本機留著的登入標記載入考卷（#798）。
  if (window.db?.signInUnconfirmed) {
    renderStandaloneLoginCard(boot, "unreachable");
    return false;
  }
  // 獨立頁沒有 app.js 的主動續期；作答、批改可能超過一小時，這裡主動排程。
  try { window.auth?.scheduleProactiveRefresh?.(); } catch (_) {}

  if (window.auth?.isLoggedIn?.()) {
    try { sessionStorage.removeItem(AUTO_LOGIN_KEY); } catch (_) {}
    return true;
  }

  if (navigator.onLine === false || globalThis.state?.offlineMode) {
    renderStandaloneLoginCard(boot, "offline");
    return false;
  }
  if (bridged && isEmbeddedBrowser()) {
    renderStandaloneLoginCard(boot, "embedded");
    return false;
  }
  // 問不到伺服器（逾時、5xx）：這個人可能其實登入著，先請他再試一次，不自動送去登入。
  if (!window.auth?.isAppLoginAvailable?.() && !isNewLoginOffCached(localStorage)) {
    renderStandaloneLoginCard(boot, "unreachable");
    return false;
  }
  // 剛登入回來、伺服器卻說沒登入（瀏覽器沒收下 cookie）：不自動再送去一次，重新整理也一樣（#798）。
  // 上次登出還沒撤銷成功也不自動：去登入會先把「待登出」的標記清掉，要會友自己按。
  if (justSignedIn) {
    try { sessionStorage.setItem(AUTO_LOGIN_KEY, String(Date.now())); } catch (_) {}
  }
  if (justSignedIn || hasPendingLogout(localStorage) || !claimAutoLogin()) {
    renderStandaloneLoginCard(boot, "signedOut");
    return false;
  }
  // 先畫按鈕再跳：沒跳成功、或從登入頁按返回時，畫面上有得按。
  renderStandaloneLoginCard(boot, "redirecting");
  await launchStandaloneLogin({ auto: true });
  return false;
}
