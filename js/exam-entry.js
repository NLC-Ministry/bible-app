// js/exam-entry.js — 「速讀測驗」獨立頁 (exam.html) 的進入點。
// 只載入測驗需要的核心（config / state / auth / db），不載 app 的 router / views /
// PWA / Tailwind / Chart。這是一個真正獨立的網頁，不會被 app 的重繪或框架限制。

// 與 js/app.js 相同的核心前置（state.js 在 module-eval 時就需要 church_campaign /
// design token 等全域）。不含 app 的 router / views / PWA / Tailwind / badge-service.ts。
import '../config.js';
import './data/bible_data.js';
import './data/bible_verse_counts.js';
import './copy/zh-Hant.js';
import './data/church_campaign.js';
import './design/design-tokens.js';
import './design/design-system-helpers.js';
import './design/icon-registry.js';
import './design/icons.js';
import './state.js';
import './auth.js';
import './auth-launch.mjs';
import './db.js';
import './utils.js';
import './gamification.js';
import { mountExamRunner } from './modules/exam.js';
import { ensureStandaloneLogin, useSignedInDataClient } from './standalone-login.mjs';

const boot = document.getElementById('exam-boot');

(async () => {
  try { window.initTheme?.(); } catch (_) {}

  // 建立 / 還原 session：沿用 app 的 db.init()；沒登入就帶著「登入完回這份測驗」去登入（#789）。
  if (!await ensureStandaloneLogin({ boot })) return;

  // 取得 state.currentUser（宣示畫面要顯示姓名）跟 state.globalPlans（測驗綁定
  // 計畫的名稱顯示）；失敗不致命。skipReadingLogs：這頁不顯示閱讀紀錄/進度，
  // 不用連帶抓那份資料。
  try {
    if (typeof window.db.loadUserData === 'function') await window.db.loadUserData(true, { skipReadingLogs: true });
  } catch (err) {
    console.warn('[exam-entry] loadUserData failed', err);
  }
  useSignedInDataClient();

  const qs = new URLSearchParams(location.search);
  const paperId = qs.get('paper') || null;
  const attemptKind = qs.get('attempt') === 'practice' ? 'practice' : 'official';
  boot?.remove();
  mountExamRunner({ paperId, standalone: true, attemptKind });
})();
