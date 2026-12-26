// #787 瀏覽器裡的確認頁：iPhone 主畫面 App 按「用 LINE 登入」→ Safari 登入 → 這裡按「是」→ 回主畫面 App 領取。
// 領到的是整個帳號，所以要讓會友看清楚是誰、是不是自己剛才按的；連結可能是別人傳來騙他按的。
const HANDOFF_URL = "/api/auth/handoff";
const REQUEST_TIMEOUT_MS = 10000;

const DEFAULT_COPY = {
  confirmTitle: "要登入主畫面的 App 嗎？",
  account: "登入的帳號：",
  unnamed: "（沒有姓名）",
  codeLabel: "請切回主畫面的 App，確認那裡顯示的數字也是：",
  warning: "如果這個連結是別人傳給你的，或主畫面的 App 沒有這個數字，請不要按「是」，直接關掉這一頁。",
  approve: "是，登入主畫面 App",
  switchAccount: "不是我，換帳號",
  approving: "處理中…",
  doneTitle: "好了，請回到主畫面的 App",
  doneText: "請在 5 分鐘內回到主畫面，打開聖經速讀的 App，會自動登入。這一頁可以關掉。",
  claimedTitle: "主畫面的 App 已經登入了",
  claimedText: "這一頁可以關掉。",
  failedTitle: "這次沒有登入成功",
  retry: "再試一次",
  reload: "重新整理",
  restart: "請回到主畫面的 App，再按一次「用 LINE 登入」。",
  tryAgain: "請再試一次；還是不行，請回到主畫面的 App 重新按「用 LINE 登入」。",
  unavailable: "教會的登入系統暫時連不上，請過幾分鐘再試一次。",
  unresolved: "目前無法讀取這個帳號的會員資料。請稍後再試；還是不行，請聯絡小組或牧區同工。",
  inactive: "這個帳號目前無法使用聖經速讀，請聯繫教會同工。",
  network: "暫時連不上，請確認網路後重新整理。"
};
// 不能用同一個連結再試的：過期、已經核准過、帳號停用。
const RESTART_ERRORS = new Set(["handoff_expired", "handoff_used"]);
const UNAVAILABLE_ERRORS = new Set(["sso_unavailable", "member_sync_unavailable", "session_store_unavailable", "id_token_invalid"]);

function getCopy() {
  return { ...DEFAULT_COPY, ...globalThis.window?.APP_COPY?.loginHandoffPage };
}

async function request(body, challenge = "") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(challenge ? `${HANDOFF_URL}?h=${encodeURIComponent(challenge)}` : HANDOFF_URL, {
      method: body ? "POST" : "GET",
      headers: { "x-nlc-auth": "1", Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      credentials: "same-origin",
      cache: "no-store",
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal
    });
    return response.ok ? await response.json() : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function loginLink(challenge, label, className) {
  const link = el("a", className, label);
  link.href = `/api/auth/login?handoff=${encodeURIComponent(challenge)}&app=browser`;
  return link;
}

function show(card, title, ...nodes) {
  card.replaceChildren(el("h1", "login-title", title), ...nodes.filter(Boolean));
}

function showFailure(card, copy, text, action) {
  show(card, copy.failedTitle, el("p", "", text), action);
}

function reloadButton(copy) {
  const button = el("button", "primary-btn", copy.reload);
  button.type = "button";
  button.addEventListener("click", () => location.reload());
  return button;
}

function showError(card, copy, error, challenge) {
  if (error === "account_inactive") return showFailure(card, copy, copy.inactive);
  if (RESTART_ERRORS.has(error) || !challenge) return showFailure(card, copy, copy.restart);
  const text = error === "account_unresolved" ? copy.unresolved
    : UNAVAILABLE_ERRORS.has(error) ? copy.unavailable : copy.tryAgain;
  return showFailure(card, copy, text, loginLink(challenge, copy.retry, "primary-btn"));
}

function showState(card, copy, result, challenge) {
  if (!result) return showFailure(card, copy, copy.network, reloadButton(copy));
  if (result.state === "approved") return show(card, copy.doneTitle, el("p", "", copy.doneText));
  if (result.state === "claimed") return show(card, copy.claimedTitle, el("p", "", copy.claimedText));
  if (result.state !== "pending") return showFailure(card, copy, copy.restart);

  const account = el("p", "login-handoff__account", [result.name || copy.unnamed, result.account].filter(Boolean).join("　"));
  const approve = el("button", "primary-btn", copy.approve);
  approve.type = "button";
  approve.addEventListener("click", async () => {
    approve.disabled = true;
    approve.textContent = copy.approving;
    // login_id＝這個畫面顯示的那次登入；別的分頁後來換了帳號就不會核准到它
    showState(card, copy, await request({ action: "approve", login_id: result.login_id }), challenge);
  });
  show(card, copy.confirmTitle,
    el("p", "", copy.account), account,
    el("p", "", copy.codeLabel), el("p", "login-handoff__code", result.code),
    el("p", "login-handoff__note", copy.warning),
    approve,
    challenge ? loginLink(challenge, copy.switchAccount, "secondary-btn") : null);
}

export async function startHandoffPage(card, { search = location.search } = {}) {
  if (!card) return;
  const copy = getCopy();
  const params = new URLSearchParams(search);
  const challenge = params.get("h") || "";
  const error = params.get("error");
  if (error) return showError(card, copy, error, challenge);
  // 從 LINE 回來的第一個頁面請求不帶 SameSite=Strict 的 cookie，載入後的同網域請求才會帶
  showState(card, copy, await request(null, challenge), challenge);
}
