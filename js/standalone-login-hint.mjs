const DEFAULT_COPY = {
  text: "在主畫面的 App 裡沒辦法用 LINE 登入。要用 LINE 的人，請複製下面的網址，貼到 Safari 的網址列打開，再按「登入」選 LINE。登入後請留在 Safari 使用，主畫面的 App 和 Safari 的登入是分開的。",
  copy: "複製網址",
  copied: "已複製，請貼到 Safari",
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
  if (!show) return;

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
}
