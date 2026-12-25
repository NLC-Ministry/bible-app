// 登入卡上的「直接進入測驗」（#789）。
// 會員中心查無此人、或會員資料一時讀不到時，首頁會停在登入卡，看不到考試卡片；
// 這兩種人其實已經登入，考試不需要會員資料（新帳號先考，考完再合併）。
// 只在有開放中的考試（或還沒交卷的作答）時出現；停用的帳號不顯示（getLoginGateCopy 的 examEntry）。
const DEFAULT_COPY = {
  open: "正在開放作答。可以先直接考，會員資料考完再處理。",
  resume: "你有一份還沒交卷的測驗，計時仍在進行。",
  button: "直接進入測驗"
};

let renderSeq = 0;

async function loadExams() {
  const { db, auth, state } = globalThis.window ?? {};
  if (!db?.getExamHomeExams || !auth?.isLoggedIn?.() || navigator.onLine === false) return [];
  // 停在這張卡時多半還沒跟 nlc-session 同步成功，先換成帶登入票的 client。
  db.useNlcDataClient?.(state?.currentProfileId || null);
  const result = await db.getExamHomeExams();
  return Array.isArray(result?.data) ? result.data : [];
}

const isEnterable = (exam) => Boolean(exam?.paperId) && (exam.canEnter === true || exam.myAttemptStatus === "in_progress");

/** visible=false 時收起來；畫面換過之後才回來的結果不會畫上去。 */
export async function renderLoginExamEntry(loginGate, { visible = false, load = loadExams } = {}) {
  const host = loginGate?.querySelector?.("[data-login-exam-entry]");
  if (!host) return;
  const seq = ++renderSeq;
  if (!visible) {
    host.classList.add("hidden");
    host.replaceChildren();
    return;
  }
  let exams = [];
  try {
    exams = (await load()).filter(isEnterable);
  } catch (err) {
    console.warn("[login-exam-entry] exam list unavailable", err);
  }
  if (seq !== renderSeq) return;

  const copy = { ...DEFAULT_COPY, ...globalThis.window?.APP_COPY?.loginExamEntry };
  host.replaceChildren(...exams.flatMap((exam) => {
    const note = document.createElement("p");
    note.textContent = `「${exam.headline || exam.title || "速讀大測驗"}」${exam.canEnter === true ? copy.open : copy.resume}`;
    const link = document.createElement("a");
    link.className = "primary-btn login-exam-entry__button";
    link.href = `exam.html?paper=${encodeURIComponent(exam.paperId)}&return=${encodeURIComponent("/")}`;
    link.textContent = copy.button;
    return [note, link];
  }));
  host.classList.toggle("hidden", exams.length === 0);
}
