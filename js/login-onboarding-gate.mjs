import {
  detectAuthenticationEnvironment,
  shouldGateInteractiveAuth
} from "./auth-environment.js";
import { renderLoginExamEntry } from "./login-exam-entry.mjs";
import { renderLoginMethodHint } from "./login-method-memory.mjs";
import { renderLoginRetryHint } from "./login-retry-hint.mjs";
import { renderStandaloneLoginHint } from "./standalone-login-hint.mjs";

export const BIBLE_HUB_CONTINUE_RETURN_TO = "/?resume=plan";

function hubContinueQuery() {
  return `member/continue?satellite=bible-app&returnTo=${encodeURIComponent(BIBLE_HUB_CONTINUE_RETURN_TO)}`;
}

export function consumeBibleHubResume(search) {
  try {
    const params = new URLSearchParams(String(search || "").replace(/^\?/, ""));
    return params.get("resume") === "plan";
  } catch {
    return false;
  }
}

// 登入只擋「沒註冊」和「停用」（#650）；姓名、會籍申請不再擋登入。
export function getLoginGateCopy(block, { hasTokens, returnedFromHub = false } = {}) {
  if (!hasTokens) {
    return {
      enterApp: false,
      title: "新生命聖經速讀計畫",
      subtitle: "跟弟兄姊妹一起速讀聖經。登入後，換裝置也能接著讀。第一次使用也從這裡開始。",
      button: "登入",
      mode: "sso",
    };
  }
  if (!block) {
    return { enterApp: true, title: "", subtitle: "", button: "", mode: "enter" };
  }
  if (block.reason === "member_not_registered") {
    // 剛從會員中心回來、確認後還是沒註冊：不再把人送回去，改成讓他自己再確認一次。
    return {
      enterApp: false,
      title: "請先到會員中心註冊",
      subtitle: returnedFromHub
        ? "還沒看到你在會員中心的資料。如果剛註冊好，請再確認一次。"
        : "這個帳號還沒在教會的會員中心註冊。註冊好回到這裡就能開始。會開啟教會的會員頁面。",
      button: returnedFromHub ? "重新確認" : "去註冊",
      mode: returnedFromHub ? "retry-sync" : "hub-continue",
      switchAccount: true,
      examEntry: true,
    };
  }
  if (block.reason === "member_context_unavailable") {
    return {
      enterApp: false,
      title: "正在確認會員資料",
      subtitle: "你已經登入了，只是資料一時讀不到。請再試一次，不用重新註冊。（代碼：MEMBER_CONTEXT_UNAVAILABLE）",
      button: "重新確認會員資料",
      mode: "retry-sync",
      examEntry: true,
    };
  }
  if (block.reason === "inactive_membership") {
    return {
      enterApp: false,
      title: "目前無法使用聖經速讀",
      subtitle: "如果會員中心已有正確資料，可能是目前畫面尚未更新，可先重新整理最新版；若仍顯示此訊息，請到會員中心查看或聯繫教會同工。",
      button: "前往會員中心",
      mode: "hub-continue",
    };
  }
  return {
    enterApp: false,
    title: "還有一步要完成",
    subtitle: "按下方按鈕繼續就好，不用重新註冊。",
    button: "繼續",
    mode: "hub-continue",
  };
}

export function hubContinueHref(auth) {
  const path = hubContinueQuery();
  if (auth && typeof auth.getMemberHubUrl === "function") {
    return auth.getMemberHubUrl(path);
  }
  return `https://member.newlife.org.tw/${path}`;
}

export function launchMemberHubContinue(auth) {
  const href = hubContinueHref(auth);
  const embedded = shouldGateInteractiveAuth(detectAuthenticationEnvironment(), {
    authEnvironmentAcknowledged: false
  });
  if (embedded && auth && typeof auth._addBrowserLaunchTransportParams === "function") {
    window.location.href = auth._addBrowserLaunchTransportParams(href);
    return;
  }
  window.location.assign(href);
}

export function applyLoginGateView({
  block,
  hasTokens,
  loginGate,
  appLayout,
  titleEl,
  subtitleEl,
  buttonEl,
  refreshActionsEl,
  returnedFromHub = false,
  storage,
} = {}) {
  const copy = getLoginGateCopy(block, { hasTokens, returnedFromHub });
  // #789：已經登入、只是會員資料沒過的人，有開放中的考試時可以直接考。
  void renderLoginExamEntry(loginGate, { visible: Boolean(copy.examEntry) });
  if (copy.enterApp) {
    renderStandaloneLoginHint(loginGate, { visible: false });
    if (loginGate) loginGate.classList.add("hidden");
    if (appLayout) appLayout.classList.remove("hidden");
    if (refreshActionsEl) refreshActionsEl.classList.add("hidden");
    return copy;
  }
  if (loginGate) loginGate.classList.remove("hidden");
  if (appLayout) appLayout.classList.add("hidden");
  if (titleEl) titleEl.textContent = copy.title;
  if (subtitleEl) subtitleEl.textContent = copy.subtitle;
  if (buttonEl) {
    buttonEl.textContent = copy.button;
    buttonEl.dataset.loginGateMode = copy.mode;
    buttonEl.dataset.loginGateReason = block?.reason || "";
  }
  // 放在按鈕之後：主畫面 App 會把登入按鈕改成「用手機、Email 或 Google 登入」（#787）。
  renderStandaloneLoginHint(loginGate, { visible: copy.mode === "sso" });
  if (refreshActionsEl) {
    if (hasTokens && block) refreshActionsEl.classList.remove("hidden");
    else refreshActionsEl.classList.add("hidden");
  }
  const query = (selector) => (loginGate && typeof loginGate.querySelector === "function"
    ? loginGate.querySelector(selector)
    : null);
  // #645：換一種方式登入會開出新帳號，會員中心不認得它，就會落在「沒註冊」（#650）。
  // 這個畫面多一個次要連結，讓會友登出改用原本的方式（#615 的 logoutToSwitchAccount）。
  const switchAccountEl = query("[data-login-switch-account]");
  if (switchAccountEl) switchAccountEl.classList.toggle("hidden", !copy.switchAccount);
  // 紅點狀態只給 showConnectionError（真正的連線錯誤／登入失效）；這裡的畫面已經把原因寫在副標。
  const statusEl = query("#gate-status-container");
  if (statusEl) statusEl.classList.add("hidden");
  // #677：只有要會友登入的畫面才提醒上次的方式。
  renderLoginMethodHint(loginGate, { visible: copy.mode === "sso", ...(storage ? { storage } : {}) });
  // #707：剛才的登入沒回來（例如卡在 Logto 的「未找到會話」）時，提醒再按一次登入。
  renderLoginRetryHint(loginGate, { visible: copy.mode === "sso", ...(storage ? { storage } : {}) });
  return copy;
}
