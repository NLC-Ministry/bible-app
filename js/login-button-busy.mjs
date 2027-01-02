// #820：按下「登入」到登入頁打開要一兩秒，畫面沒反應時會友會連按十幾下。
// 按下就換成「正在前往會員中心…」並停用；沒有離開頁面（逾時、按返回、換了畫面）就恢復。
export const LOGIN_BUSY_MAX_MS = 8000;
const DEFAULT_TEXT = "正在前往會員中心…";

let held = null; // { button, label, timer }

/** 已經在前往登入頁時回 false，呼叫端不要再開始一次。 */
export function holdLoginButton(button) {
  if (!button || held) return false;
  const busyText = globalThis.window?.APP_COPY?.auth?.loginBusy || DEFAULT_TEXT;
  held = { button, label: button.textContent, timer: setTimeout(releaseLoginButton, LOGIN_BUSY_MAX_MS) };
  button.disabled = true;
  button.textContent = busyText;
  return true;
}

export const isLoginButtonHeld = () => held !== null;

/** 恢復成按下之前的樣子。要換別的畫面時，先呼叫這支再寫新的按鈕文字。 */
export function releaseLoginButton() {
  if (!held) return;
  const { button, label, timer } = held;
  held = null;
  clearTimeout(timer);
  button.disabled = false;
  button.textContent = label;
}
