import { renderLineHandoff, stopLineHandoff } from "./login-handoff.mjs";

// #787：先試「用 LINE 登入」（自動開 Safari 再帶回來）；拿不到或打不開時才顯示這段複製網址的說明。
const DEFAULT_COPY = {
  text: "用 LINE 登入：請複製下面的網址，貼到手機的預設瀏覽器（多半是 Safari）打開，再按「登入」選 LINE。登入後請留在那個瀏覽器使用，主畫面的 App 和瀏覽器的登入是分開的。",
  copy: "複製網址",
  copied: "已複製，請貼到瀏覽器",
  copyFailed: "沒複製成功，請長按上面的網址自己複製。"
};

const copyOptionsByButton = new WeakMap();

export function isIosHomeScreenApp(nav = globalThis.navigator) {
  return nav?.standalone === true;
}

export function renderStandaloneLoginHint(loginGate, {
  visible = true,
  nav = globalThis.navigator,
  location = globalThis.location,
  clipboard = nav?.clipboard
} = {}) {
  const hint = loginGate?.querySelector?.("[data-login-standalone-hint]");
  if (!hint) return;

  const show = visible && isIosHomeScreenApp(nav);
  hint.classList.toggle("hidden", !show);
  if (!show) {
    stopLineHandoff(loginGate);
    return;
  }

  const copy = { ...DEFAULT_COPY, ...globalThis.window?.APP_COPY?.loginStandaloneHint };
  const text = hint.querySelector("[data-login-standalone-text]");
  const url = hint.querySelector("[data-login-standalone-url]");
  const button = hint.querySelector("[data-login-standalone-copy]");
  const status = hint.querySelector("[data-login-standalone-copy-status]");
  if (!text || !url || !button || !status) return;

  text.textContent = copy.text;
  url.textContent = location.host;
  button.textContent = copy.copy;

  if (!copyOptionsByButton.has(button)) {
    button.addEventListener("click", async () => {
      const { clipboard, homeUrl, status, copy } = copyOptionsByButton.get(button);
      try {
        await clipboard.writeText(homeUrl);
        status.textContent = copy.copied;
      } catch {
        status.textContent = copy.copyFailed;
      }
    });
  }
  copyOptionsByButton.set(button, { clipboard, homeUrl: location.origin + "/", status, copy });
  renderLineHandoff(loginGate);
}
