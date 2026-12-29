// #615：會友換一種方式登入（原本手機號碼、這次 Email），Logto 給的是新的 sub、
// 會員中心另建一位會員，nlc-session 三種連結方式都對不上，就開了全新的空帳號。
// 舊帳號的計畫和紀錄都還在，但會友只看到「我的計畫不見了」。
// 這裡在「沒有計畫」的空白畫面加一張提示卡，請他改用原本的方式登入。
// #663：原本的方式也可能是 Email、這次才用手機，所以卡片說出「現在」用的是哪一種，不預設原本是手機。
//
// 只在三個條件同時成立時出現：帳號建立未滿 30 天、會員中心身分有值、一個計畫都沒有。
// 資料不足（舊版 nlc-session 沒回 created_at、會員中心沒同步）就不顯示。
// #677：不再排除正式會友，會員中心可能很快就核准新帳號。真正第一次用 App 的正式會友也會看到
// 一次，按「我是第一次參加」就不再出現；新帳號不多，漏掉一位分裂的會友代價更高。

export const ACCOUNT_SWITCH_HINT_MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const DISMISS_KEY_PREFIX = "account_switch_hint_dismissed:";

export function shouldShowAccountSwitchHint({
  accountCreatedAt,
  membershipStatus,
  hasAnyPlan,
  dismissed,
  now = Date.now()
} = {}) {
  if (hasAnyPlan || dismissed) return false;
  if (!String(membershipStatus || "").trim()) return false;
  const createdAt = Date.parse(String(accountCreatedAt || ""));
  if (!Number.isFinite(createdAt)) return false;
  return now - createdAt <= ACCOUNT_SWITCH_HINT_MAX_AGE_DAYS * DAY_MS;
}

function dismissKey(profileId) {
  return `${DISMISS_KEY_PREFIX}${profileId || ""}`;
}

export function isAccountSwitchHintDismissed(profileId) {
  try {
    return localStorage.getItem(dismissKey(profileId)) === "1";
  } catch (_) {
    return false;
  }
}

function rememberDismissed(profileId) {
  try {
    localStorage.setItem(dismissKey(profileId), "1");
  } catch (_) {
    // 存不了（私密模式等）就只在這次畫面關掉
  }
}

/** 讀目前登入者的狀態決定要不要顯示；計畫清單還沒載入（null）時一律不顯示。 */
export function shouldShowAccountSwitchHintForState(appState, now = Date.now()) {
  if (!appState || !Array.isArray(appState.activePlans)) return false;
  return shouldShowAccountSwitchHint({
    accountCreatedAt: appState.currentUser?.account_created_at,
    membershipStatus: appState.membershipStatus,
    hasAnyPlan: appState.activePlans.length > 0,
    dismissed: isAccountSwitchHintDismissed(appState.currentProfileId),
    now
  });
}

function escapeText(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[ch]);
}

// 886912345678 / +886912345678 / 0912345678 → 0912-***-678
export function maskPhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("886")) digits = `0${digits.slice(3)}`;
  if (digits.length < 8) return "";
  return `${digits.slice(0, 4)}-***-${digits.slice(-3)}`;
}

// abcdef@gmail.com → ab***@gmail.com
export function maskEmail(email) {
  const value = String(email || "").trim();
  const at = value.lastIndexOf("@");
  if (at < 1 || at === value.length - 1) return "";
  const local = value.slice(0, at);
  return `${local.slice(0, local.length > 2 ? 2 : 1)}***${value.slice(at)}`;
}

// #682：遮罩後網域不變，可以判斷。Gmail 按 Google 會由 Logto 連回同一個帳號，提示才能直接建議。
export function isGmailAccount(masked) {
  return /@gmail\.com$/i.test(String(masked || ""));
}

// #663：告訴會友「現在」是哪個帳號，他才知道要換成另一個。
// 帳號只有手機或只有 Email 才說得準；兩者都有（或都沒有）就不猜。
// #682：method 只代表帳號有什麼資料，不是實際的登入方式（可能是 Google、LINE），不要顯示成「用 Email 登入」。
export function currentLoginMethod(user) {
  const phone = maskPhone(user && user.phone);
  const email = maskEmail(user && user.email);
  if (phone && !email) return { method: "phone", masked: phone };
  if (email && !phone) return { method: "email", masked: email };
  return { method: "", masked: "" };
}

// #724：上次是只有手機的帳號＝沒有 Email。Logto 註冊只收 Email，登入舊帳號時會先要求綁定郵箱；
// 會友的信箱多半已被現在的帳號用掉，這一步一定過不去，也不會導回 App。先告訴他卡在那裡就留言。
// 手機只能用密碼登入、忘記密碼只能用 Email 重設，不記得密碼的人也一樣過不去（11-29 個案重按 27 次）。
const RECOVER_EMAIL_TAKEN_NOTE = "用手機登入時如果要你輸入密碼、但你不記得密碼，或是要你「綁定郵箱」又說信箱已被使用，就不用再試了，請按畫面右下角的對話按鈕留言給我們，我們會幫你把計畫找回來。";

const RECOVER_INELIGIBLE_BODY ="你之前在這台裝置上是用 {account} 登入的，你的計畫和閱讀紀錄都在那裡，但這次沒有辦法自動找回。請按畫面右下角的對話按鈕留言給我們，我們會幫你把計畫找回來。";

function accountMarkup(masked) {
  return `<span class="account-switch-hint__account">${escapeText(masked)}</span>`;
}

function ineligibleBody(masked, copy) {
  return (copy.recoverIneligibleBody || RECOVER_INELIGIBLE_BODY).replace("{account}", () => accountMarkup(masked));
}

// #664：裝置記得上次是哪個帳號：改成驗證當時的方式就能找回。文案不提帳號、合併。
// #715：伺服器說這個帳號不能自動找回（offer.eligible === false）就不給「找回」按鈕，請他留言。
function recoverPlanMarkup(offer, copy) {
  const ineligible = offer.eligible === false;
  const template = isGmailAccount(offer.masked)
    ? (copy.recoverBodyGmail || "你之前在這台裝置上是用 {account} 登入的，你的計畫和閱讀紀錄都在那裡。按 Google 確認一次身分，就能把它們找回來，之後用之前或現在的方式登入都看得到。")
    : (copy.recoverBody || "你之前在這台裝置上是用 {account} 登入的，你的計畫和閱讀紀錄都在那裡。用上次登入的方式確認一次身分，就能把它們找回來，之後用之前或現在的方式登入都看得到。");
  const body = ineligible
    ? ineligibleBody(offer.masked, copy)
    : template.replace("{account}", () => accountMarkup(offer.masked));
  const emailTakenNote = !ineligible && offer.method === "phone"
    ? `<p class="account-switch-hint__body" data-account-recover-email-taken>${copy.recoverEmailTakenNote || RECOVER_EMAIL_TAKEN_NOTE}</p>`
    : "";
  const cta = copy.recoverCta || "確認身分，找回我的計畫";
  const recoverButton = ineligible
    ? ""
    : `<button type="button" class="primary-btn account-switch-hint__switch" data-account-recover-plan>${cta}</button>`;
  return `
    <section class="account-switch-hint" data-account-switch-hint data-recover-account="${escapeText(offer.masked)}" role="note" aria-labelledby="account-switch-hint-title">
      <h3 class="account-switch-hint__title" id="account-switch-hint-title">
        <span class="nlc-icon nlc-icon--sm" data-icon="info" aria-hidden="true"></span>
        <span>${copy.title || "找不到你的讀經計畫嗎？"}</span>
      </h3>
      <p class="account-switch-hint__body">${body}</p>
      ${emailTakenNote}
      <p class="account-switch-hint__status hidden" data-account-recover-status role="status"></p>
      <div class="account-switch-hint__actions">
        ${recoverButton}
        <button type="button" class="secondary-btn" data-account-switch-dismiss>${copy.recoverDismissCta || "不是我／我是第一次參加"}</button>
      </div>
    </section>
  `;
}

export function accountSwitchHintMarkup(currentUser, recoveryOffer = null) {
  const copy = (typeof window !== "undefined" && window.APP_COPY && window.APP_COPY.accountSwitchHint) || {};
  if (recoveryOffer) return recoverPlanMarkup(recoveryOffer, copy);
  const { method, masked } = currentLoginMethod(currentUser);
  const account = `<span class="account-switch-hint__account">${escapeText(masked)}</span>`;
  const body = method
    ? (copy.bodyKnown || "你現在是用 {account} 登入的。如果你以前參加時是用別的方式登入，計畫會在那裡，請登出後改用那個方式登入。").replace("{account}", () => account)
    : (copy.bodyUnknown || "如果你以前參加時是用另一種方式（Email 或手機號碼）登入，計畫會在那裡，請登出後改用那個方式登入。");
  return `
    <section class="account-switch-hint" data-account-switch-hint role="note" aria-labelledby="account-switch-hint-title">
      <h3 class="account-switch-hint__title" id="account-switch-hint-title">
        <span class="nlc-icon nlc-icon--sm" data-icon="info" aria-hidden="true"></span>
        <span>${copy.title || "找不到你的讀經計畫嗎？"}</span>
      </h3>
      <p class="account-switch-hint__body">${body}</p>
      <div class="account-switch-hint__actions">
        <button type="button" class="primary-btn account-switch-hint__switch" data-account-switch-logout>
          <span class="nlc-icon nlc-icon--sm" data-icon="logout" aria-hidden="true"></span>
          <span>${copy.switchCta || "登出，換別的方式登入"}</span>
        </button>
        <button type="button" class="secondary-btn" data-account-switch-dismiss>${copy.dismissCta || "我是第一次參加"}</button>
      </div>
    </section>
  `;
}

function hintCopy() {
  return (typeof window !== "undefined" && window.APP_COPY && window.APP_COPY.accountSwitchHint) || {};
}

// #715：卡片換成留言版：拿掉「找回」按鈕，說明改成請他留言，狀態訊息收起來（說明已經講了）。
function showRecoverIneligible(card) {
  const button = card.querySelector("[data-account-recover-plan]");
  if (!button) return;
  button.remove();
  const body = card.querySelector(".account-switch-hint__body");
  if (body) body.innerHTML = ineligibleBody(card.getAttribute("data-recover-account") || "", hintCopy());
  const status = card.querySelector("[data-account-recover-status]");
  if (status) {
    status.textContent = "";
    status.classList.add("hidden");
  }
}

export function bindAccountSwitchHint(container, { profileId, onSwitch, onRecover, checkEligibility, onDismiss } = {}) {
  const card = container && container.querySelector("[data-account-switch-hint]");
  if (!card) return;
  if (typeof window !== "undefined" && typeof window.hydrateIcons === "function") window.hydrateIcons(card);
  const switchBtn = card.querySelector("[data-account-switch-logout]");
  if (switchBtn) {
    switchBtn.onclick = () => {
      switchBtn.disabled = true;
      if (typeof onSwitch === "function") onSwitch();
    };
  }
  const recoverBtn = card.querySelector("[data-account-recover-plan]");
  if (recoverBtn) {
    const statusEl = card.querySelector("[data-account-recover-status]");
    recoverBtn.onclick = async () => {
      recoverBtn.disabled = true;
      statusEl.classList.add("hidden");
      // 從 Logto 按返回、瀏覽器直接還原這一頁（bfcache）：頁面不會重新跑，按鈕要自己恢復
      window.addEventListener("pageshow", event => {
        if (event.persisted) recoverBtn.disabled = false;
      }, { once: true });
      const result = typeof onRecover === "function" ? await onRecover() : null;
      if (result && result.ok) return; // 正在跳轉
      if (result && result.code === "not_eligible") {
        showRecoverIneligible(card);
        return;
      }
      recoverBtn.disabled = false;
      statusEl.textContent = (result && result.message) || "";
      statusEl.classList.toggle("hidden", !statusEl.textContent);
    };
  }
  // 先照舊顯示「找回」按鈕，問到不能找回才換成留言版：問不到（舊版函式、離線）時不擋會友。
  if (recoverBtn && typeof checkEligibility === "function") {
    Promise.resolve()
      .then(() => checkEligibility())
      .then(eligible => {
        if (eligible === false && card.isConnected) showRecoverIneligible(card);
      })
      .catch(() => {});
  }
  const dismissBtn = card.querySelector("[data-account-switch-dismiss]");
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      rememberDismissed(profileId);
      card.remove();
      if (typeof onDismiss === "function") onDismiss();
    };
  }
}

/** 計畫頁／首頁共用：登出並讓下一次登入顯示 Logto 登入頁（見 auth.logoutToSwitchAccount）。 */
export function switchToOriginalAccount() {
  const auth = typeof window !== "undefined" ? window.auth : null;
  if (auth && typeof auth.logoutToSwitchAccount === "function") return auth.logoutToSwitchAccount();
  if (auth && typeof auth.logout === "function") return auth.logout();
  return undefined;
}
